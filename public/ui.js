/**
 * Small shared UI behaviours (no data logic):
 *  - filter sidebar (drawer on phones) and the removable active-filter chips
 *  - pick the OLX photo size to display
 */

function toggleSidebar(force) {
  const open = document.body.classList.toggle('sidebar-open', force);
  const button = document.getElementById('toolbarToggle');
  if (button) button.setAttribute('aria-expanded', String(open));
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleSidebar(false); });

// Chips for every filter that differs from its page default; clicking one resets just that filter.
function renderActiveFilters() {
  const box = document.getElementById('activeFilters');
  if (!box) return;
  const reload = typeof loadListings === 'function' ? () => loadListings(0) : () => fetchTableListings(0);
  const chips = [];
  document.querySelectorAll('#sidebar input, #sidebar select').forEach((el) => {
    let label = '';
    if (el.type === 'checkbox') {
      if (el.checked === el.defaultChecked) return;
      const name = el.closest('label').querySelector('.toggle-label').textContent.trim();
      label = el.checked ? name : `Not: ${name}`;
    } else if (el.value) {
      label = el.tagName === 'SELECT' ? el.options[el.selectedIndex].text
        : el.type === 'number' ? `${el.id === 'filterMin' ? 'From' : 'To'} ${el.value} PLN`
        : `“${el.value}”`;
    } else return;
    chips.push({ el, label });
  });
  box.replaceChildren(...chips.map(({ el, label }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filter-chip';
    b.textContent = label;
    b.title = 'Remove filter';
    b.addEventListener('click', () => {
      if (el.type === 'checkbox') el.checked = el.defaultChecked; else el.value = '';
      reload();
    });
    return b;
  }));
  const count = document.getElementById('filtersCount');
  if (count) count.textContent = chips.length || '';
}

document.addEventListener('DOMContentLoaded', () => {
  // On phones the tab strip scrolls sideways; make sure the current page's tab is in view.
  const activeTab = document.querySelector('.nav-tab.active');
  if (activeTab) activeTab.scrollIntoView({ inline: 'center', block: 'nearest' });

});

// Overflow menus on cards: close when clicking anywhere else
document.addEventListener('click', (event) => {
  document.querySelectorAll('.card-menu[open]').forEach((menu) => {
    if (!menu.contains(event.target)) menu.removeAttribute('open');
  });
});

// Only one overflow menu open at a time
document.addEventListener('toggle', (event) => {
  if (!event.target.matches || !event.target.matches('.card-menu') || !event.target.open) return;
  document.querySelectorAll('.card-menu[open]').forEach((menu) => { if (menu !== event.target) menu.removeAttribute('open'); });
}, true);

// OLX picks the rendition from the URL. Its default caps height at 700px, which leaves vertical phone
// photos soft on high-density screens, so ask for up to 1000px on the long side.
function sizedPhoto(src) {
  if (!src || !src.includes('olxcdn.com')) return src;
  return src.replace(/;s=[^/]*$/, '') + ';s=1000x1000';
}
