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
import { enqueueScrape, getScrapeQueue } from '../src/queue/scrape.queue';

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
