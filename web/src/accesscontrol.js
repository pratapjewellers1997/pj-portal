import { h } from './dom.js';
import { callApi } from './api.js';
import { loadingBox, ERRORS } from './workdata.js';

// Access control (Step 14): Admin/Owner only.
//  - Matrix: which roles see which portal page ("Portal Access" tab)
//  - People: each person's Role and Active status ("People" tab)
// Both write straight to the Registry; the portal re-reads them within
// 5 minutes (or immediately after clearPortalCache() in the editor).

const errText = (e) => ERRORS[e?.message] || (e?.message === 'forbidden'
  ? 'This page is for Admin and Owner only.' : 'Something went wrong. Please try again.');

export function renderAccessControl(root, ctx) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading access control…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '🔐 Access control'),
      h('p', {}, 'Who sees which page, and each person’s role and status. Changes apply the next time they open the portal (or immediately if MIS runs the cache-clear tool).')),
    body);
  callApi('accessControl', { session: ctx.session })
    .then((d) => draw(body, d, ctx))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(e)))));
}

function draw(body, d, ctx) {
  body.replaceChildren(matrixBox(d, ctx), peopleBox(d, ctx));
}

/* ---------- Matrix: page vs role ---------- */

function matrixBox(d, ctx) {
  const status = h('span', { class: 'muted-sm', role: 'status' });
  const table = h('table', { class: 'ca-table ac-matrix' },
    h('thead', {}, h('tr', {},
      h('th', { scope: 'col' }, 'Page'),
      d.roles.map((r) => h('th', { scope: 'col' }, r)))),
    h('tbody', {}, d.pages.map((p) => h('tr', {},
      h('td', {}, p.label),
      d.roles.map((r) => h('td', {}, h('input', {
        type: 'checkbox',
        checked: Boolean(p.roles[r]) || null,
        'aria-label': `${p.label} — ${r}`,
        onchange: async (e) => {
          const box = e.target;
          box.disabled = true;
          status.textContent = 'Saving…';
          try {
            await callApi('updateAccessMatrix', { session: ctx.session, pageId: p.id, role: r, allow: box.checked });
            p.roles[r] = box.checked;
            status.textContent = 'Saved.';
          } catch (err) {
            box.checked = !box.checked;
            status.textContent = errText(err);
          }
          box.disabled = false;
        },
      })))))));
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'Page access by role'),
    h('p', { class: 'muted-sm' }, 'Tick a box to let that role see that page in the portal nav.'),
    h('div', { class: 'ca-table-wrap' }, table),
    status);
}

/* ---------- People: role + active ---------- */

function peopleBox(d, ctx) {
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find a person…', 'aria-label': 'Find a person' });
  const tbody = h('tbody', {});
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = d.people.filter((p) => !q || `${p.name} ${p.email} ${p.designation}`.toLowerCase().includes(q));
    tbody.replaceChildren(...shown.map((p) => personRow(p, d, ctx)));
    if (!shown.length) tbody.replaceChildren(h('tr', {}, h('td', { colspan: '4' }, h('p', { class: 'empty' }, 'No match.'))));
  };
  search.addEventListener('input', draw);
  draw();
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'People — role & status'),
    search,
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Name'), h('th', { scope: 'col' }, 'Email'),
          h('th', { scope: 'col' }, 'Role'), h('th', { scope: 'col' }, 'Active'))),
        tbody)));
}

function personRow(p, d, ctx) {
  const msg = h('span', { class: 'muted-sm' });
  const roleSel = h('select', { 'aria-label': `Role for ${p.name}` },
    d.roles.map((r) => h('option', { value: r, selected: p.role === r ? true : null }, r)));
  roleSel.addEventListener('change', async () => {
    const prev = p.role;
    roleSel.disabled = true;
    try {
      await callApi('updatePersonRole', { session: ctx.session, email: p.email, role: roleSel.value });
      p.role = roleSel.value;
      msg.textContent = 'Saved.';
    } catch (e) {
      roleSel.value = prev;
      msg.textContent = errText(e);
    }
    roleSel.disabled = false;
  });
  const activeBtn = h('button', {
    type: 'button', class: p.active ? 'chip on' : 'chip',
    onclick: async () => {
      activeBtn.disabled = true;
      try {
        await callApi('updatePersonActive', { session: ctx.session, email: p.email, active: !p.active });
        p.active = !p.active;
        activeBtn.className = p.active ? 'chip on' : 'chip';
        activeBtn.textContent = p.active ? 'Active' : 'Inactive';
        msg.textContent = 'Saved.';
      } catch (e) { msg.textContent = errText(e); }
      activeBtn.disabled = false;
    },
  }, p.active ? 'Active' : 'Inactive');
  return h('tr', {},
    h('td', {}, p.name, p.designation ? h('div', { class: 'muted-sm' }, p.designation) : null),
    h('td', {}, p.email),
    h('td', {}, roleSel),
    h('td', {}, activeBtn, ' ', msg));
}
