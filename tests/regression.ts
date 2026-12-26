/**
 * Regression suite for defects that lost data, hung the API or opened it up.
 * Needs a disposable Mongo and Redis:
 *   MONGO_URI=... REDIS_URI=... AUTH_PASSWORD=test npm run test:regression
 */
import assert from 'assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import { test, before, after } from 'node:test';
import mongoose from 'mongoose';
import { Worker } from 'bullmq';

process.env.PORT = '0';
process.env.AUTH_USER = 'tester';
process.env.AUTH_PASSWORD = 'test-password';
process.env.PLAYWRIGHT_ENABLED = 'false';
if (!/regression/.test(process.env.MONGO_URI || '')) {
  console.error('Refusing to run: MONGO_URI must name a disposable "regression" database.');
  process.exit(1);
}

import { app, ready } from '../src/index';
import { Venue } from '../src/models/Venue';
import { EnrichmentService } from '../src/services/enrichment.service';
import { MenuCrawlerService } from '../src/services/menuCrawler.service';
import { ImageService } from '../src/services/image.service';
import { ExporterService } from '../src/services/exporter.service';
import { isForbiddenHostname, isPrivateIp, assertPublicUrl } from '../src/services/netGuard';
import { enqueueScrape, getScrapeQueue, getDiscoverQueue } from '../src/queue/scrape.queue';

import { ScraperService } from '../src/services/scraper.service';
import { isDownloadLocation } from '../src/services/unsplash.service';
import { Scan } from '../src/models/Scan';
import { insideArea, planCells } from '../src/services/scanPlan';
import { parseTurkishAddress } from '../src/services/mapsParser';
import { isListingSite, splitUnpricedMenu } from '../src/services/dataQuality';
import { repairStoredVenues } from '../src/services/repair';

let server: http.Server;
let base = '';
const auth = `Basic ${Buffer.from('tester:test-password').toString('base64')}`;
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: auth, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any;
  try { json = JSON.parse(text); } catch { /* csv/xml */ }
  return { status: response.status, headers: response.headers, text, json };
};

const PLACE: any = {
  place_id: 'p1',
  name: 'Test Kafe',
  types: ['cafe'],
  rating: 4.5,
  user_ratings_total: 640,
  formatted_address: 'Caferağa, Moda Cd. No:1, 34710 Kadıköy/İstanbul',
  international_phone_number: '+90 216 555 11 22',
  geometry: { location: { lat: 40.98, lng: 29.02 } },
};

before(async () => {
  await ready;
  await Venue.deleteMany({});
  await getScrapeQueue().obliterate({ force: true });
  await getDiscoverQueue().obliterate({ force: true });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await mongoose.connection.dropDatabase();
  process.exit(process.exitCode || 0);
});

test('refresh keeps everything it cannot re-establish', async () => {
  await EnrichmentService.enrichPlace(PLACE, 'maps_scraper');
  await Venue.updateOne({ google_place_id: 'p1' }, {
    $set: {
      photos: [{ webp_image_url: '/uploads/images/a.webp' }],
      'menu.categories': [{ category_id: 'c', name: 'Kahve', items: [{ item_id: 'i', name: 'Latte', price: 120 }] }],
    },
  });
  const { place_id, name, geometry } = PLACE;
  await EnrichmentService.enrichPlace({ place_id, name, geometry }, 'maps_scraper', { force: true });

  const venue = (await Venue.findOne({ google_place_id: 'p1' }).lean())!;
  assert.equal(venue.primary_type, 'cafe');
  assert.equal(venue.address.formatted, PLACE.formatted_address);
  assert.equal(venue.address.district, 'Kadıköy');
  assert.deepEqual(venue.contacts.phone_numbers, ['+902165551122']);
  assert.equal(venue.photos.length, 1);
  assert.equal(venue.menu.categories[0].items[0].name, 'Latte');
});

test('hand-corrected fields and CRM state survive a re-scan', async () => {
  const id = String((await Venue.findOne({ google_place_id: 'p1' }))!._id);
  const patched = await call('PATCH', `/api/v1/venues/${id}`, {
    name: 'Doğru İsim', phone_numbers: ['+905321112233'], crm: { status: 'contacted', notes: 'Salı ara', tags: ['moda'] },
  });
  assert.equal(patched.status, 200, patched.text);
  await EnrichmentService.enrichPlace(PLACE, 'maps_scraper', { force: true });
  const venue = (await Venue.findById(id).lean())!;
  assert.equal(venue.name, 'Doğru İsim');
  assert.deepEqual(venue.contacts.phone_numbers, ['+905321112233']);
  assert.equal(venue.crm?.status, 'contacted');
  assert.equal(venue.lead?.score, 90);
  assert.equal((await call('PATCH', `/api/v1/venues/${id}`, { crm: { status: 'x' } })).status, 400);
  assert.equal((await call('PATCH', `/api/v1/venues/${id}`, { emails: ['bozuk'] })).status, 400);
});

test('contacts keep their source, and an opt-out holds', async () => {
  const at = (rows: any[], value: string) => rows.filter((s) => s.value === value).map((s) => s.origin);
  const place = { ...PLACE, place_id: 'src' };
  await EnrichmentService.storeDiscovered(place, 'maps_scraper', 'maps_scraper');
  const stub = (await Venue.findOne({ google_place_id: 'src' }).lean())!;
  const id = String(stub._id);
  assert.deepEqual(at(stub.contacts.sources!, '+902165551122'), ['maps_scraper']);

  const { ScannerService } = await import('../src/services/scanner.service');
  const scanWebsite = ScannerService.scanWebsite;
  ScannerService.scanWebsite = async () => ({
    ...(await scanWebsite.call(ScannerService)), phone_numbers: ['+902165551122', '+905330000000'], emails: ['info@kafe.test'],
  });
  try {
    await EnrichmentService.enrichPlace({ ...place, website: 'https://kafe.invalid/' }, 'maps_scraper', { force: true });
  } finally { ScannerService.scanWebsite = scanWebsite; }
  let venue = (await Venue.findById(id).lean())!;
  assert.deepEqual(at(venue.contacts.sources!, '+902165551122'), ['maps_scraper', 'website']);
  assert.deepEqual(at(venue.contacts.sources!, 'info@kafe.test'), ['website']);
  assert.equal(venue.contacts.sources!.find((s) => s.kind === 'email')!.url, 'https://kafe.invalid/');
  assert.equal(+venue.contacts.sources![0].first_seen_at, +stub.contacts.sources![0].first_seen_at);

  // Hand entry: normalised, sourced, and removed values leave no trace.
  await call('PATCH', `/api/v1/venues/${id}`, { phone_numbers: ['+902165551122', '0532 999 88 77'] });
  venue = (await Venue.findById(id).lean())!;
  assert.deepEqual(at(venue.contacts.sources!, '+905329998877'), ['manual']);
  assert.deepEqual(at(venue.contacts.sources!, '+905330000000'), []);

  const total = async (query: string) => (await call('GET', `/api/v1/venues?${query}`)).json.pagination.total;
  assert.equal(await total(`ids=${id}&phone_type=mobile`), 1);
  assert.equal(await total(`ids=${id}&phone_type=service`), 0);
  assert.equal((await call('GET', '/api/v1/venues?phone_type=x')).status, 400);
  const csv = async () => (await call('GET', `/api/v1/venues/${id}/export?format=csv`)).text;
  assert.match(await csv(), /,\+905329998877,\+902165551122,maps_scraper /);

  await call('PATCH', `/api/v1/venues/${id}`, { crm: { status: 'do_not_contact' } });
  await EnrichmentService.enrichPlace(place, 'maps_scraper', { force: true });
  venue = (await Venue.findById(id).lean())!;
  assert.equal(venue.crm?.status, 'do_not_contact');
  assert.ok(venue.crm?.opted_out_at);
  assert.equal(await total(`ids=${id}&contactable=true`), 0);
  for (const format of ['csv', 'json', 'xml']) {
    const { text } = await call('GET', `/api/v1/venues/${id}/export?format=${format}`);
    assert.doesNotMatch(text, /2165551122|5329998877|info@kafe/, format);
  }
  const bulk = async (body: object) => (await call('POST', '/api/v1/venues/bulk', { ids: [id], ...body })).json;
  assert.deepEqual(await bulk({ action: 'crm_status', value: 'contacted' }), { status: 'success', affected: 0, skipped: 1 });
  assert.deepEqual(await bulk({ action: 'delete' }), { status: 'success', affected: 0, skipped: 1 });
  assert.equal((await call('DELETE', `/api/v1/venues/${id}`)).status, 409);

  await call('PATCH', `/api/v1/venues/${id}`, { crm: { status: 'new' } });
  assert.equal((await Venue.findById(id).lean())!.crm?.opted_out_at, undefined);
  assert.equal((await call('DELETE', `/api/v1/venues/${id}`)).status, 200);
});

test('expired venues are deleted, customers and refusals are kept', async () => {
  const { config } = await import('../src/config');
  const { deleteExpiredVenues, retentionStats } = await import('../src/services/retention');
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  const row = (id: string, created: number, crm?: object) => ({
    google_place_id: `ret-${id}`, name: id, address: { formatted: 'x' }, created_at: ago(created), crm,
  });
  await Venue.collection.insertMany([
    row('old', 400), row('old-lost', 700, { status: 'lost', updated_at: ago(400) }),
    row('soon', 350), row('recent-call', 700, { status: 'contacted', updated_at: ago(10) }),
    row('customer', 900, { status: 'won', updated_at: ago(800) }),
    row('refused', 900, { status: 'do_not_contact', updated_at: ago(800) }),
  ] as any[]);
  const left = async () => (await Venue.find({ google_place_id: /^ret-/ }).sort('name').lean()).map((v) => v.name);
  const total = await Venue.countDocuments();

  assert.equal(config.retentionMonths, 0);
  assert.equal(await deleteExpiredVenues(), 0);
  config.retentionMonths = 12;
  try {
    assert.equal((await retentionStats()).due_in_30_days, 3);
    const until = async (id: string) =>
      (await call('GET', `/api/v1/venues/${(await Venue.findOne({ google_place_id: `ret-${id}` }))!._id}`)).json.data.retention_until;
    assert.equal(await until('customer'), null);
    assert.ok(new Date(await until('soon')) > new Date());
    assert.equal(await deleteExpiredVenues(), 2);
  } finally { config.retentionMonths = 0; }
  assert.deepEqual(await left(), ['customer', 'recent-call', 'refused', 'soon']);
  assert.equal(await Venue.countDocuments(), total - 2);
  await Venue.deleteMany({ google_place_id: /^ret-/ });
});

test('Turkish search ignores İ/i/ı differences', async () => {
  for (const query of ['city=istanbul', 'city=ISTANBUL', 'district=kadikoy', 'q=dogru%20isim']) {
    assert.equal((await call('GET', `/api/v1/venues?${query}`)).json.pagination.total, 1, query);
  }
});

test('summary view, segments and price comparison', async () => {
  const list = (await call('GET', '/api/v1/venues?view=summary&min_lead_score=80&crm_status=contacted&has_phone=true')).json;
  assert.equal(list.data[0].menu.item_count, 1);
  assert.equal(list.data[0].menu.categories, undefined);
  const prices = (await call('GET', '/api/v1/venues/menu-items?q=LATTE&city=istanbul')).json;
  assert.equal(prices.summary.median, 120);
  assert.equal((await call('GET', '/api/v1/venues/menu-items?q=zzz')).json.summary, null);
});

test('exports', async () => {
  const csv = await call('GET', '/api/v1/venues/export?format=csv');
  assert.match(csv.text, /,\+905321112233,/);
  const menu = await call('GET', '/api/v1/venues/export?format=menu_csv');
  assert.match(menu.text, /Kahve,Latte,,120,TRY/);
  assert.equal((await call('GET', '/api/v1/venues/export?format=exe')).status, 400);

  const venue: any = new Venue({ google_place_id: 'x', name: '=HYPERLINK("a")', address: { formatted: 'a\u0001b' } });
  assert.match(ExporterService.manyToCSV([venue]), /'=HYPERLINK/);
  assert.doesNotMatch(ExporterService.manyToXML([venue]), /\u0001/);
});

test('auth, CSRF and information exposure', async () => {
  assert.equal((await fetch(`${base}/api/v1/venues`)).status, 401);
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok' });
  const evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
  const read = await call('GET', '/api/v1/venues', undefined, evil);
  assert.equal(read.headers.get('access-control-allow-origin'), null);
  assert.equal((await call('POST', '/api/v1/venues/bulk', { ids: [], action: 'delete' }, evil)).status, 403);
});

test('a form POST left over from the Cloudflare check opens the dashboard', async () => {
  const headers = { authorization: auth, origin: base, 'content-type': 'application/x-www-form-urlencoded' };
  const response = await fetch(`${base}/?v=3`, { method: 'POST', headers, body: 'x=1' });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>/);
  assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 401);
});

test('SSRF guard', async () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '[::1]', '[::ffff:7f00:1]', '169.254.169.254', 'mongo', 'a.internal']) {
    assert.ok(isForbiddenHostname(host), host);
  }
  assert.ok(!isPrivateIp('8.8.8.8') && !isForbiddenHostname('example.com'));
  await assert.rejects(assertPublicUrl('http://2130706433/'));
  assert.equal((await call('POST', '/api/v1/venues/ingest', { url: 'http://192.168.1.1/x' })).status, 400);
});

test('robots.txt groups and wildcards', () => {
  const parse = MenuCrawlerService.parseRobots;
  assert.deepEqual(parse('User-agent: *\nDisallow: /admin\n\nUser-agent: BadBot\nDisallow: /'), ['-/admin']);
  assert.deepEqual(parse('User-agent: *\nUser-agent: Foo\nDisallow: /a'), ['-/a']);
  assert.ok(!MenuCrawlerService.isAllowed(['-/*.pdf$'], '/x/menu.pdf'));
  assert.ok(MenuCrawlerService.isAllowed(['-/*.pdf$'], '/x/menu.pdf/a'));
});

test('path-only Next.js image URLs keep their host', () => {
  assert.equal(ImageService.optimizeUrl('https://x.com/_next/image?url=%2Fimg%2Fa.jpg&w=64'), 'https://x.com/img/a.jpg');
});

test('a finished job does not swallow the next request for the same venue', async () => {
  const data: any = { place: { place_id: 'dup', name: 'Dup' }, source: 'web_menu' };
  const id = (await enqueueScrape(data))!;
  const first = (await getScrapeQueue().getJob(id))!;
  assert.equal(await enqueueScrape(data), id);
  await first.remove();

  const worker = new Worker('scrape', async () => { throw new Error('boom'); }, {
    connection: { url: process.env.REDIS_URI, maxRetriesPerRequest: null } as any,
    prefix: 'placefind',
  });
  const failed = new Promise((resolve) => worker.once('failed', resolve));
  await getScrapeQueue().add('enrich-venue', data, { jobId: id, attempts: 1 });
  await failed;
  await worker.close();
  assert.equal(await (await getScrapeQueue().getJob(id))!.getState(), 'failed');

  await enqueueScrape(data);
  assert.equal(await (await getScrapeQueue().getJob(id))!.getState(), 'waiting');
  const jobs = await call('GET', `/api/v1/venues/jobs?ids=${id}`);
  assert.equal(jobs.json.data[0].label, 'Dup');
});

test('bulk actions', async () => {
  const id = String((await Venue.findOne({ google_place_id: 'p1' }))!._id);
  assert.equal((await call('POST', '/api/v1/venues/bulk', { ids: [id], action: 'crm_status', value: 'won' })).json.affected, 1);
  assert.equal((await call('POST', '/api/v1/venues/bulk', { ids: [id], action: 'refresh' })).status, 202);
  assert.equal((await call('POST', '/api/v1/venues/bulk', { ids: ['bad'], action: 'delete' })).status, 400);
  assert.equal((await call('POST', '/api/v1/venues/bulk', { ids: [id], action: 'delete' })).json.affected, 1);
});

test('area scans split the area, reject place names and can be cancelled', async () => {
  await Scan.deleteMany({});
  const square = [[[[32.8, 39.8], [32.9, 39.8], [32.9, 39.9], [32.8, 39.9], [32.8, 39.8]]]];
  assert.ok(insideArea(square, { lat: 39.85, lng: 32.85 }) && !insideArea(square, { lat: 39.95, lng: 32.85 }));
  assert.equal(planCells({ lat: 39.9, lng: 32.85 }, 1000).length, 1);
  const cells = planCells({ lat: 39.85, lng: 32.85 }, 10000, square);
  assert.ok(cells.length > 4 && cells.every((cell) => insideArea(square, cell)));
  assert.ok(planCells({ lat: 39.9, lng: 32.85 }, 50000).length <= 60);

  const start = (body: unknown) => call('POST', '/api/v1/venues/scans', body);
  assert.equal((await start({ keywords: [], lat: 39.9, lng: 32.8 })).status, 400);
  assert.equal((await start({ keywords: ['çankaya'], place: 'Çankaya, Ankara' })).status, 400);
  assert.equal((await start({ keywords: ['kafe'], lat: 39.9, lng: 32.8, provider: 'outscraper' })).status, 400);
  const scan = await start({ keywords: ['kafe', 'pide'], lat: 39.9, lng: 32.8, radius: 5000, coverage: 'full' });
  assert.equal(scan.status, 202, scan.text);
  assert.equal(scan.json.data.total, 2 * scan.json.data.cell_count);
  assert.equal((await start({ keywords: ['kafe'], lat: 39.9, lng: 32.8 })).status, 409);
  assert.equal((await call('POST', `/api/v1/venues/scans/${scan.json.data._id}/cancel`)).json.data.status, 'cancelled');
  assert.equal(await getDiscoverQueue().getWaitingCount(), 0);
  assert.equal((await call('GET', '/api/v1/venues/scans')).json.data[0].area, undefined);
});

test('a discovered venue is visible at once and still gets its audit', async () => {
  const place = { ...PLACE, place_id: 'stub' };
  await EnrichmentService.storeDiscovered(place, 'maps_scraper', 'maps_scraper');
  const stub = (await Venue.findOne({ google_place_id: 'stub' }).lean())!;
  assert.equal(stub.enrichment.status, 'queued');
  assert.equal(stub.address.district, 'Kadıköy');
  assert.equal((await EnrichmentService.enrichPlace(place, 'maps_scraper')).skipped, false);
  assert.equal((await EnrichmentService.enrichPlace(place, 'maps_scraper')).skipped, true);
});

test('captions, marketplaces and odd addresses are not mistaken for venue data', async () => {
  const item = (name: string, price: number): any => ({ item_id: name, name, price, webp_image_url: `/${name}.webp` });
  const captions: any = [{ category_id: 'c', name: 'x', items: [item('Güzel bir gün', 0)] }];
  assert.deepEqual(splitUnpricedMenu(captions).categories, []);
  assert.equal(splitUnpricedMenu(captions).photos.length, 1);
  assert.equal(splitUnpricedMenu([{ ...captions[0], items: [item('Çay', 20), item('Kek', 90), item('Tost', 80), item('Su', 0)] }]).categories[0].items.length, 4);
  assert.deepEqual(splitUnpricedMenu([{ ...captions[0], items: [item('Reklam', 385)] }]).categories, []);
  const prices = ['1.395', '1.400 ₺', '12.500,50 TL', '1,250.50', '110,00', '17.5', '₺85', '1.250.000'].map((raw) => ScraperService.parsePrice(raw));
  assert.deepEqual(prices, [1395, 1400, 12500.5, 1250.5, 110, 17.5, 85, 1250000]);
  assert.ok(isListingSite('https://www.yemeksepeti.com/restaurant/x') && isListingSite('https://www.google.com/search?q=a'));
  assert.ok(!isListingSite('https://www.barispide.com.tr/'));

  assert.equal(parseTurkishAddress('Kızılay, No:4 cafe06490 Çankaya/Ankara').district, 'Çankaya');
  assert.equal(parseTurkishAddress('90. Sokak 8, Hatay, X, TR').city, 'Hatay');
  const both = parseTurkishAddress('Gayret, İvedik Cd. No:11, 06170 Yenimahalle/Ankara, Ankara, X, TR');
  assert.deepEqual([both.city, both.district], ['Ankara', 'Yenimahalle']);

  await Venue.create({
    google_place_id: 'old', name: 'Eski', data_source: 'web_menu', address: { formatted: '90. Sokak 8, Hatay, X, TR', city: 'X' },
    contacts: { phone_numbers: ['+903252400445'], emails: ['help@sgroup.com', 'a@hs01.kep.tr'], website_url: 'https://www.yemeksepeti.com/restaurant/x' },
    digital_presence: { has_website: true },
  });
  assert.ok((await repairStoredVenues()) >= 1);
  const old = (await Venue.findOne({ google_place_id: 'old' }).lean())!;
  assert.deepEqual([old.address.city, old.contacts.phone_numbers.length, old.contacts.emails], ['Hatay', 0, ['a@hs01.kep.tr']]);
  assert.equal(await repairStoredVenues(), 0);
});

test('the Unsplash key is only ever sent to the Unsplash download endpoint', () => {
  assert.ok(isDownloadLocation('https://api.unsplash.com/photos/LBI7cgq3pbM/download?ixid=abc'));
  for (const bad of ['https://evil.test/photos/a/download', 'http://api.unsplash.com/photos/a/download', 'https://api.unsplash.com@evil.test/photos/a/download',
    'https://api.unsplash.com/me', 'https://api.unsplash.com/photos/a/../../me', 'x', null]) assert.equal(isDownloadLocation(bad), false, String(bad));
});
