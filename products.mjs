const products = [
  { id: 'bpx-pro', name: 'BPX PRO', path: './' },
  { id: 'bpx', name: 'BPX', path: './bpx/' },
];
const about = { id: 'about', name: '關於我', path: './about/' };
const moduleUrl = new URL(import.meta.url);
const pageVersion = moduleUrl.searchParams.get('v');

for (const navigation of document.querySelectorAll('[data-product-navigation]')) {
  for (const { id, name, path } of [...products, about]) {
    const link = document.createElement('a');
    link.className = id === about.id ? 'view-button about-link' : 'view-button product-link';
    const destination = new URL(path, moduleUrl);
    if (pageVersion) destination.searchParams.set('v', pageVersion);
    link.href = destination.href;
    link.textContent = name;
    if (navigation.dataset.productNavigation === id) link.setAttribute('aria-current', 'page');
    navigation.append(link);
  }
}

for (const menu of document.querySelectorAll('.mobile-menu')) {
  const trigger = menu.querySelector('summary');
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.open) return;
    event.preventDefault();
    menu.open = false;
    trigger.focus();
  });
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
  });
  document.addEventListener('click', event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  matchMedia('(min-width: 56rem)').addEventListener('change', event => {
    if (event.matches) menu.open = false;
  });
}
