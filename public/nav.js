// Navbar behaviour, shared by every page (no inline scripts, so the strict CSP still holds):
//   - the wordmark settles into a solid bar once the page scrolls            (.scrolled)
//   - the bar slides away while you scroll down and returns when you scroll up (.nav-hidden)
(() => {
  const nav = document.querySelector(".nav");
  if (!nav) return;

  const TOP = 80;    // near the top of the page the bar is always shown
  const DOWN = 12;   // px of steady downward scrolling before it hides
  const UP = 8;      // px of steady upward scrolling before it comes back
  let lastY = window.scrollY, run = 0, queued = false;

  const setHidden = hidden => nav.classList.toggle("nav-hidden", hidden);
  // Never hide the bar from under someone who is using it: keyboard focus inside it, or the account menu open.
  // (:focus-visible, not :focus, so a link you just clicked with the mouse doesn't pin the bar open.)
  const inUse = () => !!nav.querySelector(":focus-visible, .acct-menu:not(.hide)");

  const update = () => {
    queued = false;
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const y = Math.min(Math.max(window.scrollY, 0), max);   // ignore rubber-band overscroll at either end
    nav.classList.toggle("scrolled", y > 24);
    const d = y - lastY; lastY = y;
    if (d) run = (d > 0) === (run > 0) ? run + d : d;        // distance travelled in the current direction
    if (y <= TOP || run <= -UP) setHidden(false);
    else if (run >= DOWN && !inUse()) setHidden(true);
  };

  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  addEventListener("scroll", queue, { passive: true });
  addEventListener("resize", queue, { passive: true });
  addEventListener("pageshow", queue);                        // back/forward cache restores the page mid-scroll
  nav.addEventListener("focusin", () => setHidden(false));    // tabbing into the bar always reveals it
  update();
})();