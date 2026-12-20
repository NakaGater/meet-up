// Stryker disable all: logic-free browser bootstrap of the landing page (one observer, one attribute); exercised by the accessibility checks.
// The header's sign-in button shows once the hero's own button has scrolled away. Without this script it is always there.
const head = document.querySelector('.lp-head');
const cta = document.getElementById('lp-cta');
if (head && cta) {
  new IntersectionObserver(
    (entries) => head.setAttribute('data-cta', entries.at(-1)?.isIntersecting === true ? 'hidden' : 'shown'),
    // The sticky header covers the top of the page.
    { rootMargin: '-60px 0px 0px 0px' },
  ).observe(cta);
}
export {};
