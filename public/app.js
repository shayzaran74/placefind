'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Scraped links are untrusted: only web addresses and our own paths survive. */
const safeUrl = (value) => (/^(https?:\/\/|\/(?!\/))/i.test(String(value || '')) ? String(value) : '');
const link = (url, text) => (safeUrl(url)
  ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text || url)}</a>` : '');
const number = new Intl.NumberFormat('tr-TR');
const money = (value, currency) => {
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: currency || 'TRY', maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(value);
  } catch {
    return `${number.format(value)} ${currency}`;
  }
};
const date = (value) => (value ? new Date(value).toLocaleString('tr-TR', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const day = (value) => new Date(value).toLocaleDateString('tr-TR', { dateStyle: 'medium' });

const CRM = { new: 'Yeni', contacted: 'Arandı', interested: 'İlgileniyor', won: 'Müşteri oldu', lost: 'Olumsuz', do_not_contact: 'İletişime geçme' };
const ORIGINS = {
  maps_scraper: 'Google Haritalar', google_places: 'Google Haritalar', outscraper: 'Google Haritalar (Outscraper)',
  apify: 'Google Haritalar (Apify)', website: 'Kendi sayfası', manual: 'Elle girildi', mock: 'Örnek veri',
};
const phoneTag = (phone) => {
  if (/^\+905\d{9}$/.test(phone)) return '<span class="tag warn">Cep</span>';
  if (/^\+90[2-4]\d{9}$/.test(phone)) return '<span class="tag good">Sabit hat</span>';
  return /^\+90[89]\d{9}$/.test(phone) ? '<span class="tag good">Santral</span>' : '';
};
const REASONS = {
  no_qr_menu: 'QR menüsü yok', no_website: 'Web sitesi yok', website_down: 'Sitesi açılmıyor',
  no_online_ordering: 'Online siparişi yok', has_phone: 'Telefonu var', has_email: 'E-postası var',
  busy: '100+ yorum', very_busy: '500+ yorum',
};
const STATUS = {
  pending: ['Bekliyor', ''], queued: ['Sırada', 'warn'], processing: ['Taranıyor', 'warn'],
  failed: ['Hata', 'bad'], captcha_blocked: ['Engellendi', 'bad'],
};
const SEGMENTS = [
  ['Tümü', {}],
  ['Sıcak fırsatlar', { min_lead_score: 70, crm_status: 'new' }],
  ['QR menüsü yok', { has_qr_menu: false }],
  ['Web sitesi yok', { has_website: false }],
  ['Başka platform kullanıyor', { has_qr_menu: true }],
  ['Telefonu olanlar', { has_phone: true, contactable: true }],
  ['Sabit hattı olanlar', { phone_type: 'landline', contactable: true }],
  ['E-postası olanlar', { has_email: true, contactable: true }],
  ['Menüsü alınanlar', { has_menu: true }],
];

// ── API ──────────────────────────────────────────────────────────────────────
async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api/v1${path}`, {
      ...options,
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new Error('Sunucuya ulaşılamadı. Bağlantınızı kontrol edip yeniden deneyin.');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.message || `Sunucu isteği tamamlayamadı (HTTP ${response.status}).`);
  }
  if (!payload) throw new Error('Sunucudan beklenmeyen bir yanıt geldi.');
  return payload;
}

function toast(message, { error = false, sticky = false } = {}) {
  const node = document.createElement('div');
  node.className = `toast${error ? ' err' : ''}`;
  node.textContent = message;
  // A modal dialog makes everything outside it inert and paints above it.
  ($('dialog[open]') || document.body).append($('#toasts'));
  $('#toasts').append(node);
  if (!sticky) setTimeout(() => node.remove(), error ? 8000 : 4500);
  return node;
}
const fail = (error) => toast(error.message, { error: true });

function confirmDelete(text) {
  const dialog = $('#confirm');
  $('#confirmText').textContent = text;
  dialog.returnValue = 'no';
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }));
}

const empty = (title, text, action = '') =>
  `<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${action}</div>`;
const skeleton = (rows = 6) => `<div class="table-wrap">${'<div class="skeleton"></div>'.repeat(rows)}</div>`;

// ── Mekanlar ─────────────────────────────────────────────────────────────────
const PAGE_SIZE = 25;
const state = { page: 1, segment: 0, selected: new Set(), venues: [], request: 0 };
const filters = $('#filters');

function filterParams() {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(SEGMENTS[state.segment][1])) params.set(key, value);
  for (const [key, value] of new FormData(filters)) if (String(value).trim()) params.set(key, String(value).trim());
  return params;
}

function venueRow(venue) {
  const presence = venue.digital_presence || {};
  const contacts = venue.contacts || {};
  const score = venue.lead?.score ?? 0;
  const [statusText, statusTone] = STATUS[venue.enrichment?.status] || [];
  const place = [venue.address?.district, venue.address?.city].filter(Boolean).join(', ') || venue.address?.formatted;
  const cover = safeUrl(venue.cover_image);
  const crm = venue.crm?.status || 'new';
  const optedOut = crm === 'do_not_contact';
  const phone = contacts.phone_numbers?.[0];
  return `<tr>
    <td class="cell-check"><input type="checkbox" data-select="${venue._id}" aria-label="${esc(venue.name)} seç" ${state.selected.has(venue._id) ? 'checked' : ''}></td>
    <td><div class="venue">
      ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy">` : `<span class="noimg" aria-hidden="true">${esc((venue.name || '?')[0])}</span>`}
      <div><button type="button" data-open="${venue._id}">${esc(venue.name)}</button>
        <span class="sub">${esc(place)}</span>
        ${statusText ? `<span class="tag ${statusTone}">${statusText}</span>` : ''}
        ${venue.data_source === 'mock' ? '<span class="tag bad">Örnek veri</span>' : ''}</div>
    </div></td>
    <td><span class="score ${score >= 70 ? 'hot' : score >= 45 ? 'warm' : ''}" title="${esc((venue.lead?.reasons || []).map((r) => REASONS[r]).join(', '))}">${score}</span></td>
    <td class="hide-sm nowrap">${venue.rating ? `${number.format(venue.rating)} <span class="sub">${number.format(venue.user_ratings_total || 0)} yorum</span>` : '<span class="muted">Yok</span>'}</td>
    <td class="hide-sm">${presence.has_qr_menu ? `<span class="tag">${esc(presence.qr_menu_provider || 'Var')}</span>` : '<span class="muted">Yok</span>'}</td>
    <td class="hide-sm nowrap">${venue.menu?.item_count ? `${number.format(venue.menu.item_count)} ürün` : ['queued', 'processing'].includes(venue.enrichment?.status) ? '<span class="muted">İnceleniyor</span>' : '<span class="muted">Yok</span>'}</td>
    <td class="hide-sm nowrap">${optedOut ? '<span class="tag bad">İletişime geçme</span>' : ''}
      ${phone && !optedOut ? `<a href="tel:${esc(phone)}">${esc(phone)}</a> ${phoneTag(phone)}` : ''}
      ${contacts.emails?.[0] && !optedOut ? `<span class="sub">${esc(contacts.emails[0])}</span>` : ''}
      ${!optedOut && !phone && !contacts.emails?.length ? '<span class="muted">Yok</span>' : ''}</td>
    <td><select data-crm="${venue._id}" aria-label="${esc(venue.name)} satış durumu" ${optedOut ? 'disabled title="Bu işaret yalnızca mekan detayından kaldırılır"' : ''}>${crmOptions(crm)}</select></td>
  </tr>`;
}
const crmOptions = (current) => Object.entries(CRM)
  .map(([key, text]) => `<option value="${key}" ${key === current ? 'selected' : ''}>${text}</option>`).join('');

async function loadVenues({ page = 1, quiet = false } = {}) {
  state.page = page;
  const request = ++state.request;
  const host = $('#venues');
  if (!quiet) host.innerHTML = skeleton();
  try {
    const params = filterParams();
    params.set('view', 'summary');
    params.set('page', page);
    params.set('limit', PAGE_SIZE);
    const { data, pagination } = await api(`/venues?${params}`);
    // A slower, older response must not overwrite a newer one.
    if (request !== state.request) return;
    if (!data.length && page > 1) return void loadVenues({ page: Math.max(1, pagination.pages) });

    state.venues = data;
    const filtered = [...params.keys()].some((key) => !['view', 'page', 'limit', 'sort'].includes(key));
    if (data.length) {
      host.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th class="cell-check"><input type="checkbox" id="selectAll" aria-label="Sayfadakilerin hepsini seç"></th>
          <th>Mekan</th><th title="Eksikleri, ulaşılabilirliği ve yoğunluğuna göre 0-100">Potansiyel</th><th class="hide-sm">Puan</th>
          <th class="hide-sm">QR menü</th><th class="hide-sm">Menü</th><th class="hide-sm">İletişim</th><th>Durum</th></tr></thead>
        <tbody>${data.map(venueRow).join('')}</tbody></table></div>`;
    } else {
      host.innerHTML = filtered
        ? empty('Eşleşen mekan yok', 'Filtreleri gevşetin ya da temizleyin.')
        : empty('Henüz mekan yok', 'Bir bölgeyi tarayın ya da bildiğiniz menü adreslerini yapıştırın.', '<a class="btn primary" href="#topla">Veri topla</a>');
    }
    $('#pager').innerHTML = pagination.pages > 1
      ? `<button class="btn" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Önceki</button>
         <span class="muted">${page} / ${pagination.pages} · ${number.format(pagination.total)} mekan</span>
         <button class="btn" data-page="${page + 1}" ${page >= pagination.pages ? 'disabled' : ''}>Sonraki</button>` : '';
    syncSelection();
  } catch (error) {
    if (request === state.request) host.innerHTML = empty('Liste yüklenemedi', error.message, '<button class="btn" data-retry>Yeniden dene</button>');
  }
}

async function loadStats() {
  const { summary, by_city: cities, by_qr_provider: platforms, retention } = await api('/venues/stats');
  $('#summary').textContent = summary.total_venues
    ? `${number.format(summary.total_venues)} mekan, ${number.format(summary.hot_leads)} sıcak fırsat, ${number.format(summary.menu_items)} menü ürünü${retention.due_in_30_days ? `. ${number.format(retention.due_in_30_days)} kaydın saklama süresi 30 gün içinde doluyor` : ''}`
    : '';
  $('#cities').innerHTML = cities.map((row) => `<option value="${esc(row.city)}">`).join('');
  const select = filters.elements.provider;
  const current = select.value;
  select.innerHTML = '<option value="">Hepsi</option>' + platforms
    .map((row) => `<option value="${esc(row.provider)}">${esc(row.provider)} (${row.count})</option>`).join('');
  select.value = current;
}
const refreshAll = () => {
  loadVenues({ page: state.page, quiet: true });
  loadStats().catch(() => {});
};

function renderSegments() {
  $('#segments').innerHTML = SEGMENTS.map(([label], index) =>
    `<button type="button" data-segment="${index}" aria-pressed="${index === state.segment}">${label}</button>`).join('');
}

function syncSelection() {
  $('#bulkbar').hidden = !state.selected.size;
  $('#bulkCount').textContent = `${state.selected.size} mekan seçili`;
  const boxes = $$('[data-select]');
  const all = $('#selectAll');
  if (all) all.checked = boxes.length > 0 && boxes.every((box) => box.checked);
}
function clearSelection() {
  state.selected.clear();
  $$('[data-select]').forEach((box) => { box.checked = false; });
  syncSelection();
}

function download(params, format) {
  params.set('format', format);
  params.set('limit', 5000);
  location.href = `/api/v1/venues/export?${params}`;
}

let filterTimer;
filters.addEventListener('input', () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => { clearSelection(); loadVenues(); }, 300);
});
filters.addEventListener('submit', (event) => event.preventDefault());
filters.addEventListener('reset', () => {
  state.segment = 0;
  renderSegments();
  clearSelection();
  setTimeout(loadVenues); // Fields clear only after this event finishes.
});
$('#segments').addEventListener('click', (event) => {
  const button = event.target.closest('[data-segment]');
  if (!button) return;
  state.segment = Number(button.dataset.segment);
  renderSegments();
  clearSelection();
  loadVenues();
});
$('#pager').addEventListener('click', (event) => {
  const page = Number(event.target.dataset.page);
  if (page) loadVenues({ page }).then(() => scrollTo({ top: 0 }));
});
$('#venues').addEventListener('click', (event) => {
  const opener = event.target.closest('[data-open]');
  if (opener) openVenue(opener.dataset.open);
  if (event.target.closest('[data-retry]')) loadVenues({ page: state.page });
});
$('#venues').addEventListener('change', async ({ target }) => {
  if (target.id === 'selectAll') {
    $$('[data-select]').forEach((box) => {
      box.checked = target.checked;
      state.selected[target.checked ? 'add' : 'delete'](box.dataset.select);
    });
    syncSelection();
  } else if (target.dataset.select) {
    state.selected[target.checked ? 'add' : 'delete'](target.dataset.select);
    syncSelection();
  } else if (target.dataset.crm) {
    try {
      await api(`/venues/${target.dataset.crm}`, { method: 'PATCH', body: { crm: { status: target.value } } });
      toast(`Durum: ${CRM[target.value]}`);
      if (target.value === 'do_not_contact') loadVenues({ page: state.page, quiet: true });
    } catch (error) {
      fail(error);
      loadVenues({ page: state.page, quiet: true });
    }
  }
});

const exportMenu = $('#exportMenu');
const toggleExport = (open) => {
  exportMenu.hidden = !open;
  $('#exportToggle').setAttribute('aria-expanded', String(open));
};
$('#exportToggle').addEventListener('click', () => toggleExport(exportMenu.hidden));
exportMenu.addEventListener('click', (event) => {
  if (event.target.dataset.export) download(filterParams(), event.target.dataset.export);
  toggleExport(false);
});
document.addEventListener('click', (event) => { if (!event.target.closest('.menu-wrap')) toggleExport(false); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') toggleExport(false); });

const skippedText = ({ skipped }) => (skipped ? `. ${skipped} mekan "İletişime geçme" işaretli olduğu için atlandı` : '');
$('#bulkbar').addEventListener('click', async (event) => {
  const action = event.target.dataset.bulk;
  if (!action) return;
  const ids = [...state.selected];
  if (action === 'clear') return clearSelection();
  if (action === 'export') return download(new URLSearchParams({ ids: ids.join(',') }), 'csv');
  if (action === 'delete' && !(await confirmDelete(`${ids.length} mekan, menüleri ve satış notlarıyla birlikte silinsin mi? Bu işlem geri alınamaz.`))) return;
  try {
    const result = await api('/venues/bulk', { method: 'POST', body: { ids, action } });
    if (action === 'refresh') track(`${ids.length} mekan yeniden taranıyor`, result.job_ids);
    else toast(`${result.affected} mekan silindi${skippedText(result)}`);
    clearSelection();
    refreshAll();
  } catch (error) { fail(error); }
});
$('#bulkStatus').addEventListener('change', async ({ target }) => {
  const value = target.value;
  target.value = '';
  if (!value) return;
  try {
    const result = await api('/venues/bulk', { method: 'POST', body: { ids: [...state.selected], action: 'crm_status', value } });
    toast(`${result.affected} mekan: ${CRM[value]}${skippedText(result)}`);
    clearSelection();
    refreshAll();
  } catch (error) { fail(error); }
});

// ── Mekan detayı ─────────────────────────────────────────────────────────────
const drawer = $('#drawer');

function menuHtml(menu) {
  const categories = menu?.categories || [];
  if (!categories.length) return '<p class="muted">Bu mekanın menüsü bulunamadı. Menü adresini biliyorsanız "Veri topla" ekranından ekleyebilirsiniz.</p>';
  return categories.map((category, index) => `<details class="menu-cat" ${index === 0 ? 'open' : ''}>
    <summary>${esc(category.name)} (${category.items.length})</summary>
    <ul>${category.items.map((item) => {
      const image = safeUrl(item.webp_image_url || item.original_image_url);
      return `<li>${image ? `<img src="${esc(image)}" alt="" loading="lazy">` : ''}
        <div>${esc(item.name)}${item.description ? `<span class="sub">${esc(item.description)}</span>` : ''}
          ${item.variants?.length ? `<span class="sub">${item.variants.map((v) => `${esc(v.name)}: ${esc(money(v.price, item.currency))}`).join(' · ')}</span>` : ''}</div>
        <strong class="nowrap">${item.price ? esc(money(item.price, item.currency || menu.currency)) : '<span class="muted">Fiyat yok</span>'}</strong></li>`;
    }).join('')}</ul></details>`).join('');
}

function drawerHtml(venue) {
  const contacts = venue.contacts || {};
  const presence = venue.digital_presence || {};
  const [lng, lat] = venue.location?.coordinates || [];
  const optedOut = venue.crm?.status === 'do_not_contact';
  const sources = (value) => {
    const rows = (contacts.sources || []).filter((source) => source.value === value).map((source) =>
      `${link(source.url, ORIGINS[source.origin]) || esc(ORIGINS[source.origin] || source.origin)}, ${esc(day(source.first_seen_at))}`);
    return `<span class="sub">${rows.length ? `Kaynak: ${rows.join(' · ')}` : 'Kaynağı kayıtlı değil'}</span>`;
  };
  const phone = contacts.phone_numbers?.[0];
  const mobile = contacts.phone_numbers?.find((value) => /^\+905\d{9}$/.test(value));
  const mail = contacts.emails?.[0];
  const mapUrl = lat != null
    ? `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${venue.name} ${venue.address?.city || ''}`)}`;
  const social = Object.entries(contacts.social_media || {}).map(([name, url]) => link(url, name[0].toUpperCase() + name.slice(1))).filter(Boolean);
  const facts = [
    ['Adres', esc(venue.address?.formatted)],
    ['Telefon', (contacts.phone_numbers || []).map((p) => `${optedOut ? esc(p) : `<a href="tel:${esc(p)}">${esc(p)}</a>`} ${phoneTag(p)}${sources(p)}`).join('')],
    ['E-posta', (contacts.emails || []).map((e) => `${optedOut ? esc(e) : `<a href="mailto:${esc(e)}">${esc(e)}</a>`}${sources(e)}`).join('')],
    ['Web sitesi', link(contacts.website_url)],
    ['QR menü', presence.has_qr_menu ? `${esc(presence.qr_menu_provider || 'Var')} ${link(presence.qr_menu_url, 'Aç')}` : 'Yok'],
    ['Online sipariş', (presence.ordering_channels || []).map((c) => link(c.url, c.name) || esc(c.name)).join(', ') || 'Yok'],
    ['Sosyal medya', social.join(', ')],
    ['Puan', venue.rating ? `${number.format(venue.rating)} (${number.format(venue.user_ratings_total || 0)} yorum)` : ''],
    ['Tür', esc((venue.categories || []).join(', '))],
    ['Saatler', (venue.opening_hours?.weekday_text || []).map(esc).join('<br>')],
    ['Ödeme', esc((venue.payment_methods || []).join(', '))],
    ['Son tarama', esc(date(venue.enrichment?.last_run_at))],
    ['Silinme tarihi', venue.retention_until ? `${esc(day(venue.retention_until))}<span class="sub">Satış takibini güncellerseniz süre yeniden başlar</span>` : ''],
  ].filter(([, value]) => value);

  return `<header>
      <div><h2 id="drawerTitle">${esc(venue.name)}</h2>
        <span class="muted">${esc([venue.address?.district, venue.address?.city].filter(Boolean).join(', '))}</span></div>
      <button type="button" class="btn" data-act="close">Kapat</button>
    </header>
    <div class="body">
      <div class="actions">
        ${phone && !optedOut ? `<a class="btn primary" href="tel:${esc(phone)}">Ara</a>` : ''}
        ${mobile && !optedOut ? `<a class="btn" href="https://wa.me/${mobile.slice(1)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ''}
        ${mail && !optedOut ? `<a class="btn" href="mailto:${esc(mail)}">E-posta yaz</a>` : ''}
        <a class="btn" href="${esc(mapUrl)}" target="_blank" rel="noopener noreferrer">Haritada aç</a>
        <button type="button" class="btn" data-act="refresh">Yeniden tara</button>
      </div>
      ${optedOut ? `<p class="notice bad">Bu mekan kendisiyle iletişime geçilmesini istemiyor${venue.crm.opted_out_at ? ` (${esc(day(venue.crm.opted_out_at))})` : ''}. Aramayın, mesaj göndermeyin. Dışa aktarılan listelerde telefonu ve e-postası yer almaz.</p>` : ''}
      ${venue.enrichment?.error ? `<p class="notice">Son taramada eksik kalanlar: ${esc(venue.enrichment.error)}</p>` : ''}

      <section><h3>Satış potansiyeli: ${venue.lead?.score ?? 0} / 100</h3>
        <div class="reasons">${(venue.lead?.reasons || []).map((r) => `<span class="tag good">${esc(REASONS[r] || r)}</span>`).join('')}</div></section>

      <form class="edit" data-form="crm"><h3>Satış takibi</h3>
        <div class="row"><label class="grow">Durum<select name="status">${crmOptions(venue.crm?.status || 'new')}</select></label>
          <label class="grow">Etiketler, virgülle<input name="tags" value="${esc((venue.crm?.tags || []).join(', '))}"></label></div>
        <label>Notlar<textarea name="notes" rows="3" maxlength="5000">${esc(venue.crm?.notes)}</textarea></label>
        <div><button class="btn primary">Kaydet</button></div></form>

      <section><h3>Bilgiler</h3>
        <dl class="facts">${facts.map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join('')}</dl>
        ${venue.location_precision === 'area' ? '<p class="muted">Konum yaklaşık: yalnızca semt merkezi biliniyor.</p>' : ''}
        <details><summary>Bilgileri düzelt</summary>
          <form class="edit" data-form="facts">
            <label>Ad<input name="name" required value="${esc(venue.name)}"></label>
            <label>Telefonlar, virgülle<input name="phone_numbers" value="${esc((contacts.phone_numbers || []).join(', '))}"></label>
            <label>E-postalar, virgülle<input name="emails" value="${esc((contacts.emails || []).join(', '))}"></label>
            <p class="muted">Düzelttiğiniz alanlar sonraki taramalarda değişmez.</p>
            <div><button class="btn">Düzeltmeyi kaydet</button></div></form></details></section>

      <section><h3>Menü</h3><div>${menuHtml(venue.menu)}</div></section>

      <section><h3>Bu mekanı dışa aktar</h3><div class="actions">
        ${[['json', 'JSON'], ['xml', 'XML'], ['menu_csv', 'Menü CSV']].map(([format, text]) =>
          `<a class="btn" href="/api/v1/venues/${venue._id}/export?format=${format}" download>${text}</a>`).join('')}
        <button type="button" class="btn danger" data-act="delete">Mekanı sil</button></div></section>
    </div>`;
}

async function openVenue(id) {
  try {
    const { data } = await api(`/venues/${id}`);
    drawer.innerHTML = drawerHtml(data);
    drawer.dataset.id = id;
    drawer.dataset.name = data.name;
    if (!drawer.open) drawer.showModal();
    drawer.scrollTop = 0;
  } catch (error) { fail(error); }
}
drawer.addEventListener('close', () => document.body.append($('#toasts')));
drawer.addEventListener('click', async (event) => {
  if (event.target === drawer) return drawer.close();
  const action = event.target.dataset.act;
  const { id, name } = drawer.dataset;
  if (action === 'close') drawer.close();
  if (action === 'refresh') {
    event.target.disabled = true;
    try {
      const result = await api(`/venues/${id}/refresh`, { method: 'POST', body: {} });
      if (result.job_id) track(`${name} yeniden taranıyor`, [result.job_id]);
      else { toast('Tarama tamamlandı'); openVenue(id); }
    } catch (error) { fail(error); }
    event.target.disabled = false;
  }
  if (action === 'delete' && await confirmDelete(`${name}, menüsü ve satış notlarıyla birlikte silinsin mi? Bu işlem geri alınamaz.`)) {
    try {
      await api(`/venues/${id}`, { method: 'DELETE' });
      drawer.close();
      state.selected.delete(id);
      toast(`${name} silindi`);
      refreshAll();
    } catch (error) { fail(error); }
  }
});
const list = (value) => String(value).split(',').map((part) => part.trim()).filter(Boolean);
drawer.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  const body = form.dataset.form === 'crm'
    ? { crm: { status: data.status, notes: data.notes, tags: list(data.tags) } }
    : { name: data.name, phone_numbers: list(data.phone_numbers), emails: list(data.emails) };
  try {
    await api(`/venues/${drawer.dataset.id}`, { method: 'PATCH', body });
    toast('Kaydedildi');
    openVenue(drawer.dataset.id);
    refreshAll();
  } catch (error) { fail(error); }
});

// ── İş takibi ────────────────────────────────────────────────────────────────
/** Survives a reload: the work continues on the server either way. */
const tracked = new Map();
const persist = () => {
  try { localStorage.setItem('placefind.jobs', JSON.stringify([...tracked.values()].map(({ label, ids }) => ({ label, ids })))); } catch { /* private mode */ }
};

async function jobsById(ids) {
  const found = [];
  for (let i = 0; i < ids.length; i += 40) {
    const query = ids.slice(i, i + 40).map(encodeURIComponent).join(',');
    found.push(...(await api(`/venues/jobs?ids=${query}`)).data);
  }
  return found;
}

function track(label, ids) {
  const node = toast('', { sticky: true });
  const entry = { label, ids, errors: 0 };
  tracked.set(node, entry);
  persist();
  const show = (text, done, total) => {
    node.innerHTML = `${esc(text)}<progress ${total ? `value="${done}" max="${total}"` : ''}></progress>`;
  };
  const finish = (text, error) => {
    tracked.delete(node);
    persist();
    node.remove();
    toast(text, { error });
    refreshAll();
  };
  show(`${label}…`);

  const tick = async () => {
    try {
      const jobs = await jobsById(entry.ids);
      entry.errors = 0;
      const discovery = jobs.find((job) => job.kind === 'discovery');
      if (discovery) {
        if (discovery.state === 'failed') return finish(`${label}: ${discovery.failed_reason}`, true);
        if (discovery.state !== 'completed') show(`${label}: mekanlar aranıyor…`);
        else if (!discovery.result?.job_ids?.length) return finish(`${label}: sonuç bulunamadı. ${discovery.result?.warning || ''}`);
        else { entry.ids = discovery.result.job_ids; persist(); }
      } else {
        // Jobs the queue has already expired are finished ones.
        const open = jobs.filter((job) => !['completed', 'failed'].includes(job.state)).length;
        const failed = jobs.filter((job) => job.state === 'failed');
        const skipped = jobs.filter((job) => job.result?.skipped).length;
        const total = entry.ids.length;
        if (!open) {
          const parts = [`${total - failed.length - skipped} mekan işlendi`];
          if (skipped) parts.push(`${skipped} tanesi zaten kayıtlıydı`);
          if (failed.length) parts.push(`${failed.length} hata (${failed[0].failed_reason})`);
          return finish(`${label}: ${parts.join(', ')}`, failed.length > 0);
        }
        show(`${label}: ${total - open} / ${total}`, total - open, total);
      }
    } catch (error) {
      if (++entry.errors >= 5) return finish(`${label}: durum alınamadı. ${error.message}`, true);
    }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 1000);
}

const JOB_STATE = { completed: ['Tamamlandı', 'good'], failed: ['Hata', 'bad'], active: ['Çalışıyor', 'warn'], waiting: ['Sırada', ''], prioritized: ['Sırada', ''], delayed: ['Bekliyor', ''] };
async function loadJobs() {
  try {
    const { data, queue } = await api('/venues/jobs');
    $('#jobSummary').textContent = `${queue.active} çalışıyor, ${queue.waiting} sırada, ${queue.failed} hata`;
    $('#jobs').innerHTML = data.length ? `<div class="table-wrap"><table>
      <thead><tr><th>İş</th><th>Durum</th><th>Sonuç</th><th class="hide-sm">Başlangıç</th></tr></thead><tbody>
      ${data.map((job) => {
        const [text, tone] = JOB_STATE[job.state] || [job.state, ''];
        const result = job.result || {};
        const outcome = job.state === 'failed' ? job.failed_reason
          : job.state !== 'completed' ? ''
          : job.kind === 'discovery' ? (result.skipped ? 'Atlandı' : `${result.discovered} yeni${result.known ? `, ${result.known} kayıtlı` : ''}`)
          : result.skipped ? 'Zaten kayıtlı'
          : `${result.pages_crawled || 0} sayfa, ${result.images_converted || 0} görsel`;
        return `<tr><td><strong>${esc(job.label)}</strong><span class="sub">${job.kind === 'discovery' ? 'Bölge taraması' : 'Mekan inceleme'}</span></td>
          <td><span class="tag ${tone}">${esc(text)}</span></td><td>${esc(outcome)}</td><td class="hide-sm nowrap">${esc(date(job.created_on))}</td></tr>`;
      }).join('')}</tbody></table></div>` : empty('Yakın zamanda iş yok', 'Başlattığınız taramalar burada görünür.', '<a class="btn primary" href="#topla">Veri topla</a>');
  } catch (error) { $('#jobs').innerHTML = empty('İşler yüklenemedi', error.message); }
}

// ── Formlar ──────────────────────────────────────────────────────────────────
function onSubmit(form, handler) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('button:not([type=button])', form);
    const message = $('.form-error', form);
    if (message) message.hidden = true;
    button.disabled = true;
    try {
      await handler(Object.fromEntries(new FormData(form)));
    } catch (error) {
      if (message) { message.textContent = error.message; message.hidden = false; } else fail(error);
    } finally {
      button.disabled = false;
    }
  });
}

const TOPICS = {
  'Yeme içme': ['restoran', 'kafe', 'kahvaltı', 'kebap', 'döner', 'pide lahmacun', 'burger', 'pizza', 'köfte', 'tavuk',
    'çiğ köfte', 'balık restoranı', 'ev yemekleri', 'steakhouse', 'uzak doğu mutfağı', 'vegan restoran', 'tatlıcı', 'pastane',
    'fırın', 'dondurmacı', 'kahveci', 'çay bahçesi', 'bar pub', 'meyhane'],
  'Diğer işletmeler': ['otel', 'market', 'kasap', 'şarküteri', 'kuruyemiş', 'kuaför', 'güzellik salonu', 'spor salonu',
    'düğün salonu', 'çiçekçi', 'eczane', 'veteriner'],
};
$('#topics').innerHTML = Object.entries(TOPICS).map(([group, words], index) => `<div class="topic-group">
  <div class="topic-head"><strong>${group}</strong><button type="button" class="link" data-all="${index}">Hepsini seç</button></div>
  <div class="chips">${words.map((word) => `<label class="chip"><input type="checkbox" name="topic" value="${word}" data-group="${index}"${word === 'restoran' || word === 'kafe' ? ' checked' : ''}><span>${word}</span></label>`).join('')}</div></div>`).join('');

const scanForm = $('#scanForm');
function syncScanForm() {
  const { radius, coverage } = scanForm.elements;
  const whole = radius.value === '0';
  if (whole) coverage.value = 'full';
  coverage.disabled = whole;
  $('#maxField').hidden = coverage.value === 'full';
  const count = $$('[name=topic]:checked', scanForm).length + list(scanForm.elements.extra.value).length;
  $('#topicCount').textContent = `${count} seçili`;
  $('#scanHint').textContent = coverage.value === 'full'
    ? 'Tam tarama bölgeyi parçalara ayırıp her konuyu her parçada arar. Saatler sürebilir; sekmeyi kapatsanız da sunucuda devam eder.'
    : '';
  for (const button of $$('[data-all]', scanForm)) {
    const boxes = $$(`[data-group="${button.dataset.all}"]`, scanForm);
    button.textContent = boxes.every((box) => box.checked) ? 'Seçimi kaldır' : 'Hepsini seç';
  }
}
scanForm.addEventListener('input', syncScanForm);
scanForm.addEventListener('click', ({ target }) => {
  if (target.dataset.all === undefined) return;
  const boxes = $$(`[data-group="${target.dataset.all}"]`, scanForm);
  const value = !boxes.every((box) => box.checked);
  boxes.forEach((box) => { box.checked = value; });
  syncScanForm();
});
scanForm.elements.point.addEventListener('input', ({ target }) => { scanForm.elements.place.required = !target.value.trim(); });
onSubmit(scanForm, async (data) => {
  const keywords = [...$$('[name=topic]:checked', scanForm).map((box) => box.value), ...list(data.extra)];
  if (!keywords.length) throw new Error('En az bir konu seçin.');
  const body = {
    keywords, radius: Number(data.radius), coverage: scanForm.elements.coverage.value,
    max_results: Number(data.max_results) || undefined, provider: data.provider || undefined,
    force: Boolean(data.force), include_photos: Boolean(data.include_photos),
  };
  if (data.point.trim()) {
    const [lat, lng] = data.point.split(/[,\s]+/).map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('Koordinatı "39.9208, 32.8541" biçiminde yazın.');
    Object.assign(body, { lat, lng });
  } else body.place = data.place.trim();
  const { data: scan } = await api('/venues/scans', { method: 'POST', body });
  toast(`${scan.label} taraması başladı: ${number.format(scan.total)} arama`);
  await loadScans();
  location.hash = 'mekanlar';
});

// ── Taramalar ────────────────────────────────────────────────────────────────
const SCAN_STATE = { running: ['Sürüyor', 'warn'], completed: ['Tamamlandı', 'good'], cancelled: ['Durduruldu', ''], blocked: ['Google engelledi', 'bad'] };
let scanTimer;
let scanFound = -1;
const ago = (value) => {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value)) / 1000));
  return seconds < 60 ? `${seconds} saniye önce` : `${Math.round(seconds / 60)} dakika önce`;
};
function scanCard(scan) {
  const [text, tone] = SCAN_STATE[scan.status];
  const current = scan.keywords[Math.min(scan.keywords.length - 1, Math.floor(scan.done / scan.cell_count))];
  const topics = scan.keywords.length > 4 ? `${scan.keywords.slice(0, 4).join(', ')} ve ${scan.keywords.length - 4} konu daha` : scan.keywords.join(', ');
  return `<article class="scan">
    <div class="scan-head"><strong>${esc(scan.label)}</strong><span class="tag ${tone}">${text}</span>
      ${scan.status === 'running' ? `<button type="button" class="link" data-cancel="${scan._id}">Durdur</button>` : `<span class="muted">${esc(date(scan.created_at))}</span>`}</div>
    <p class="scan-count"><strong>${number.format(scan.found)}</strong> yeni mekan bulundu, ${number.format(scan.enriched)} tanesi incelendi</p>
    ${scan.status === 'running' ? `<p>Şu an aranan: <strong>${esc(current)}</strong> · son hareket ${ago(scan.updated_at)}</p>
    <progress value="${scan.done}" max="${scan.total}" aria-label="Tamamlanan arama"></progress>
    <p class="muted">${number.format(scan.done)} / ${number.format(scan.total)} arama bitti. Bir arama 10 dakikayı bulabilir; mekanlar bu sırada listeye düşmeye devam eder.</p>`
      : `<p class="muted">${esc(topics)} · ${number.format(scan.done)} / ${number.format(scan.total)} arama</p>`}
    ${scan.failed ? `<p class="muted">${number.format(scan.failed)} arama başarısız</p>` : ''}
    ${scan.status === 'blocked' ? '<p class="notice">Google bu sunucudan gelen aramaları geçici olarak engelledi. Bulunanlar kaydedildi. Birkaç saat sonra aynı taramayı yeniden başlatın; kayıtlı mekanlar atlanır.</p>'
      : scan.failed && scan.last_error ? `<p class="muted">Son hata: ${esc(scan.last_error)}</p>` : ''}
  </article>`;
}
async function loadScans() {
  clearTimeout(scanTimer);
  let busy = false;
  try {
    const { data } = await api('/venues/scans');
    const running = data.filter((scan) => scan.status === 'running');
    busy = running.length > 0 || data.some((scan) => scan.enriched < scan.found && Date.now() - new Date(scan.updated_at) < 600000);
    for (const host of $$('[data-scans]')) {
      host.innerHTML = (host.dataset.scans === 'all' ? data : running).map(scanCard).join('');
    }
    // Show new rows as they arrive, unless the operator is busy in the table.
    const found = data.reduce((sum, scan) => sum + scan.found + scan.enriched, 0);
    const idle = !state.selected.size && !$('#venues').contains(document.activeElement);
    if (found !== scanFound && idle && !$('#view-mekanlar').hidden) {
      if (scanFound >= 0) refreshAll();
      scanFound = found;
    }
  } catch { /* the health line already reports an unreachable server */ }
  scanTimer = setTimeout(loadScans, busy ? 8000 : 30000);
}
document.addEventListener('click', async ({ target }) => {
  const id = target.dataset?.cancel;
  if (!id) return;
  target.disabled = true;
  try {
    await api(`/venues/scans/${id}/cancel`, { method: 'POST', body: {} });
    toast('Tarama durduruldu. Bulunan mekanlar duruyor.');
  } catch (error) { fail(error); }
  loadScans();
});

onSubmit($('#ingestForm'), async (data) => {
  const urls = [...new Set(data.urls.split(/[\s,]+/).filter(Boolean))];
  if (!urls.length) throw new Error('En az bir adres girin.');
  const ids = [];
  for (let i = 0; i < urls.length; i += 25) {
    const result = await api('/venues/ingest', { method: 'POST', body: {
      urls: urls.slice(i, i + 25), name: urls.length === 1 && data.name.trim() ? data.name.trim() : undefined,
      max_pages: Number(data.max_pages) || undefined, force: Boolean(data.force), include_photos: Boolean(data.include_photos),
    } });
    ids.push(...(result.jobs || []).map((job) => job.job_id));
  }
  if (ids.length) track(urls.length === 1 ? 'Menü alınıyor' : `${urls.length} menü alınıyor`, ids);
  else toast(`${urls.length} adres işlendi`);
  $('#ingestForm').elements.urls.value = '';
  location.hash = 'mekanlar';
});

onSubmit($('#priceForm'), async (data) => {
  const host = $('#prices');
  host.innerHTML = skeleton(4);
  try {
    const { summary, data: rows } = await api(`/venues/menu-items?${new URLSearchParams(data)}`);
    if (!summary) {
      host.innerHTML = empty('Fiyat bulunamadı', `Topladığınız menülerde "${data.q}" için fiyatlı bir ürün yok.`);
      return;
    }
    const cell = (label, value) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`;
    host.innerHTML = `<dl class="stats">
        ${cell('Ortanca', money(summary.median, summary.currency))}${cell('Ortalama', money(summary.average, summary.currency))}
        ${cell('En düşük', money(summary.min, summary.currency))}${cell('En yüksek', money(summary.max, summary.currency))}
        ${cell('Mekan', number.format(summary.venue_count))}${cell('Ürün', number.format(summary.count))}</dl>
      ${summary.excluded_other_currency ? `<p class="muted">${summary.excluded_other_currency} ürün farklı para biriminde olduğu için katılmadı.</p>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Ürün</th><th>Mekan</th><th class="hide-sm">Bölge</th><th class="num">Fiyat</th><th class="num">Ortancaya göre</th></tr></thead><tbody>
      ${rows.map((row) => {
        const delta = Math.round((row.price / summary.median - 1) * 100);
        return `<tr><td>${esc(row.item)}<span class="sub">${esc(row.category)}</span></td>
          <td><div class="venue"><button type="button" data-open="${row.venue_id}">${esc(row.venue)}</button></div></td>
          <td class="hide-sm">${esc([row.district, row.city].filter(Boolean).join(', '))}</td>
          <td class="num nowrap"><strong>${esc(money(row.price, row.currency))}</strong></td>
          <td class="num muted">${delta > 0 ? '+' : ''}${delta}%</td></tr>`;
      }).join('')}</tbody></table></div>
      ${summary.count > rows.length ? `<p class="muted">En düşük fiyatlı ${rows.length} ürün gösteriliyor; özet ${number.format(summary.count)} ürünün tamamını kapsar.</p>` : ''}`;
  } catch (error) {
    host.innerHTML = '';
    throw error;
  }
});
$('#prices').addEventListener('click', (event) => {
  const opener = event.target.closest('[data-open]');
  if (opener) openVenue(opener.dataset.open);
});

onSubmit($('#photoForm'), async (data) => {
  const host = $('#photos');
  host.innerHTML = '<p class="muted">Görseller aranıyor…</p>';
  try {
    const { data: result } = await api('/photos/unsplash', { method: 'POST', body: { ...data, count: Number(data.count) } });
    if (result.remaining_quota != null) $('#quota').textContent = `Bu saat kalan arama: ${result.remaining_quota}`;
    host.innerHTML = result.photos.length ? `<div class="gallery">${result.photos.map((photo) => {
      const url = photo.original_url;
      // Unsplash's image server converts and names the file itself.
      const file = new URL(url);
      file.searchParams.set('fm', 'webp');
      file.searchParams.set('dl', `${photo.id}.webp`);
      const credit = photo.photographer || {};
      return `<figure><img src="${esc(safeUrl(url))}" alt="${esc(photo.alt_description || data.query)}" loading="lazy">
        <figcaption><span>${link(credit.link, credit.name)} / ${link(photo.unsplash_url, 'Unsplash')}</span>
          <a href="${esc(safeUrl(file.href))}" data-chosen="${esc(photo.download_location || '')}" target="_blank" rel="noopener">İndir</a>
          <button type="button" class="link" data-chosen="${esc(photo.download_location || '')}" data-copy="${esc(url)}">Adresi kopyala</button></figcaption></figure>`;
    }).join('')}</div>` : empty('Görsel bulunamadı', 'Unsplash İngilizce etiketlenir; İngilizcesini deneyin: salad, soup, dessert.');
  } catch (error) {
    host.innerHTML = '';
    throw error;
  }
});
$('#photos').addEventListener('click', async (event) => {
  const { copy: url, chosen } = event.target.dataset;
  // Unsplash counts downloads for its photographers; a miss must not block the user.
  if (chosen) api('/photos/unsplash/download', { method: 'POST', body: { download_location: chosen } }).catch(() => {});
  if (!url) return;
  try {
    await navigator.clipboard.writeText(new URL(url, location.origin).href);
    toast('Adres kopyalandı');
  } catch { toast('Tarayıcı panoya erişime izin vermedi.', { error: true }); }
});

// ── Gezinme ──────────────────────────────────────────────────────────────────
let jobsTimer;
function route() {
  const views = $$('.view').map((view) => view.id.slice(5));
  const current = views.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'mekanlar';
  for (const name of views) $(`#view-${name}`).hidden = name !== current;
  for (const item of $$('.topbar nav a')) {
    if (item.hash === `#${current}`) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  document.title = `${$(`#view-${current} h1`).textContent} | PlaceFind`;
  scrollTo({ top: 0 });
  clearInterval(jobsTimer);
  if (current === 'isler') { loadJobs(); jobsTimer = setInterval(loadJobs, 5000); }
  if (current === 'mekanlar') refreshAll();
}
addEventListener('hashchange', route);

async function loadHealth() {
  const node = $('#health');
  try {
    const status = await api('/status');
    const names = { outscraper: 'Outscraper', apify: 'Apify', places_api: 'Places API' };
    const sources = scanForm.elements.provider;
    for (const { provider, configured } of status.providers.available) {
      if (configured && names[provider] && !$(`[value="${provider}"]`, sources)) sources.add(new Option(names[provider], provider));
    }
    const problems = [];
    if (status.redis_state !== 'connected') problems.push('Kuyruk kapalı');
    if (!status.image_pipeline.writable) problems.push('Görsel klasörü yazılamıyor');
    node.textContent = problems.join(' · ') || (status.queue.active ? `${status.queue.active} iş çalışıyor` : 'Sistem hazır');
    node.classList.toggle('bad', problems.length > 0);
  } catch {
    node.textContent = 'Sunucuya ulaşılamıyor';
    node.classList.add('bad');
  }
}

// Broken remote images (error does not bubble, so listen while capturing).
document.addEventListener('error', ({ target }) => { if (target.tagName === 'IMG') target.classList.add('noimg'); }, true);

const crmChoices = Object.entries(CRM).map(([key, text]) => `<option value="${key}">${text}</option>`).join('');
filters.elements.crm_status.insertAdjacentHTML('beforeend', crmChoices);
$('#bulkStatus').insertAdjacentHTML('beforeend', crmChoices);
renderSegments();
syncScanForm();
route();
loadScans();
loadHealth();
setInterval(loadHealth, 30000);
try {
  for (const { label, ids } of JSON.parse(localStorage.getItem('placefind.jobs') || '[]')) track(label, ids);
} catch { /* unreadable storage */ }
