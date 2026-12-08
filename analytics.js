/**
 * S.M. Badminton Tourney 3 · Privacy-First Analytics (GA4 + First-Party)
 * Respects Cookie Settings (sp3_cookie_consent / sp3_cookie_preferences.analytics).
 * Tracks: register_click, form_start, form_submit, form_error, status_check, tv_view.
 */
(function () {
  const ENDPOINT = '/api/analytics/event';
  let gaLoaded = false;
  let formStarted = false;

  function canTrack() {
    try {
      const consent = localStorage.getItem('sp3_cookie_consent');
      if (consent === 'essential') return false;
      const prefs = localStorage.getItem('sp3_cookie_preferences');
      if (prefs && JSON.parse(prefs).analytics === false) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function initGa4IfConfigured() {
    if (gaLoaded || !canTrack()) return;
    const gaId = window.SP3_GA4_ID || (window.TOURNEY_CONFIG && window.TOURNEY_CONFIG.ga4MeasurementId);
    if (!gaId) return;
    gaLoaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', gaId, { anonymize_ip: true });
    const s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(gaId);
    document.head.appendChild(s);
  }

  function getSessionId() {
    try {
      let sid = sessionStorage.getItem('sp3_sid');
      if (!sid) {
        sid = 's_' + Math.random().toString(36).slice(2, 11) + Date.now().toString(36);
        sessionStorage.setItem('sp3_sid', sid);
      }
      return sid;
    } catch (e) {
      return 's_fallback';
    }
  }

  function sendEvent(eventType, eventData = {}) {
    if (!canTrack()) return;
    initGa4IfConfigured();

    if (typeof window.gtag === 'function') {
      try { window.gtag('event', eventType, eventData); } catch (e) {}
    }

    const payload = {
      event: eventType,
      path: window.location.pathname || '/',
      hash: window.location.hash || '',
      referrer: document.referrer ? new URL(document.referrer, location.href).hostname : 'direct',
      sessionId: getSessionId(),
      screen: `${window.innerWidth}x${window.innerHeight}`,
      theme: document.documentElement.getAttribute('data-theme') || 'light',
      timestamp: new Date().toISOString(),
      data: eventData
    };

    if (navigator.sendBeacon) {
      try {
        const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        navigator.sendBeacon(ENDPOINT, blob);
        return;
      } catch (e) {}
    }

    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(() => {});
  }

  window.sp3TrackEvent = sendEvent;

  window.addEventListener('sp3_cookie_consent_updated', () => {
    if (canTrack()) initGa4IfConfigured();
  });

  window.addEventListener('DOMContentLoaded', () => {
    initGa4IfConfigured();
    const p = window.location.pathname || '/';
    if (p.includes('/tv')) {
      sendEvent('tv_view', { title: document.title });
    } else {
      sendEvent('page_view', { title: document.title });
    }

    document.addEventListener('focusin', (e) => {
      if (!formStarted && e.target && e.target.closest && e.target.closest('#pairForm')) {
        formStarted = true;
        sendEvent('form_start', { form: 'pairForm' });
      }
    });

    document.addEventListener('click', (e) => {
      const target = e.target.closest('a, button, [data-track]');
      if (!target) return;

      if (target.matches('.cta-main-btn, .header-reg-btn, [onclick*="openRegister"]')) {
        sendEvent('register_click', { label: target.innerText.trim().slice(0, 40) });
      } else if (target.matches('.nav-pill-live, [href*="/tv"]')) {
        sendEvent('tv_view', { source: 'nav_click' });
      } else if (target.matches('#themeToggleBtn, .theme-toggle-btn')) {
        sendEvent('theme_toggle', { nextTheme: document.documentElement.getAttribute('data-theme') });
      }
    }, true);
  });
})();
