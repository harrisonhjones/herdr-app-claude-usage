// Claude plan usage in the status bar.
//
// Reads the account's 5-hour and weekly limits from
// GET https://api.anthropic.com/api/oauth/usage, using Claude Code's own
// OAuth sign-in (~/.claude/.credentials.json, or the Keychain on macOS).
// The token is read fresh for each fetch, sent only to api.anthropic.com,
// and never stored in shared state, logged or drawn.
// Endpoint and parsing follow https://github.com/cunderw/herdr-claude-usage.

import { View, div, svg } from 'gpui-kit';
import { h_flex, v_flex, InputState, Input } from 'gpui-base';
import {
  spaces,
  agents,
  theme,
  run,
  exec,
  window,
  keys,
  home,
  readTextFile,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  props,
  checking,
} from 'herdr';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const SHARED_KEY = 'claude.usage';
const SHARED_ERR_KEY = 'claude.error';
const SHARED_REFRESHING_KEY = 'claude.refreshing';
const CFG_SHARED_KEY = 'claude.config';
const SHOW_5H_KEY = 'claude.show5h';
const SHOW_5H_RESET_KEY = 'claude.show5hReset';
const SHOW_WEEK_KEY = 'claude.showWeek';
const SHOW_WEEK_RESET_KEY = 'claude.showWeekReset';
const REFRESH_MS = 3 * 60 * 1000; // the endpoint answers 429 when asked too often
const BACKOFF_MS = 5 * 60 * 1000; // after an error
const WARN_AT = 80;
const DANGER_AT = 95;

function readConfig() {
  return shared(CFG_SHARED_KEY) ?? {};
}

function toggleOn(key, defaultOn = false) {
  const value = shared(key);
  return value == null ? defaultOn : Boolean(value);
}

/** @param {number} pct */
function usageWarning(pct) {
  return pct >= DANGER_AT ? '#e06c75' : pct >= WARN_AT ? '#e5c07b' : null;
}

const pad = (n) => String(n).padStart(2, '0');

// The endpoint writes six fractional digits; keep three so any Date parser takes it.
const parseTime = (s) => (s ? new Date(String(s).replace(/(\.\d{3})\d+/, '$1')).getTime() : null);

function until(ms) {
  if (!ms) return '';
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${pad(m % 60)}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function fmtClock(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

// --- Data ---------------------------------------------------------------

function parseCredentials(text) {
  try {
    return JSON.parse(text)?.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

async function credentials(dir) {
  if (window()?.platform === 'macos') {
    const r = await exec('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w']).catch(
      () => null,
    );
    const found = r?.code === 0 ? parseCredentials(r.stdout) : null;
    if (found) return found;
  }
  const text = await readTextFile(`${dir}/.credentials.json`).catch(() => null);
  return text ? parseCredentials(text) : null;
}

function claudeDir() {
  const dir = String(readConfig().claudeDir ?? '').trim();
  return (dir || '~/.claude').replace(/^~(?=\/|\\|$)/, home());
}

function planName(o) {
  const tier = /max_(\d+x)/.exec(o.rateLimitTier ?? '');
  if (tier) return `Max ${tier[1]}`;
  const s = o.subscriptionType ?? '';
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

function parseWindows(j) {
  const windows = [];
  const put = (key, label, pct, resets) => {
    if (typeof pct === 'number') windows.push({ key, label, pct, resets: resets ?? null });
  };
  put('five_hour', '5-hour', j?.five_hour?.utilization, j?.five_hour?.resets_at);
  put('seven_day', 'Weekly', j?.seven_day?.utilization, j?.seven_day?.resets_at);
  put('seven_day_opus', 'Opus weekly', j?.seven_day_opus?.utilization, j?.seven_day_opus?.resets_at);
  put('seven_day_sonnet', 'Sonnet weekly', j?.seven_day_sonnet?.utilization, j?.seven_day_sonnet?.resets_at);
  for (const l of j?.limits ?? []) {
    const name = l?.kind === 'weekly_scoped' ? l.scope?.model?.display_name : null;
    if (name && !windows.some((w) => w.label === `${name} weekly`)) {
      put(`scoped:${name}`, `${name} weekly`, l.percent, l.resets_at);
    }
  }
  return windows;
}

async function fetchUsage() {
  if (shared(SHARED_REFRESHING_KEY)) return; // already in flight
  setShared(SHARED_REFRESHING_KEY, true);
  const prev = shared(SHARED_KEY);
  const fail = (message, plan) => {
    setShared(SHARED_ERR_KEY, message);
    // Keep the last good numbers on screen, but remember when we last tried.
    setShared(SHARED_KEY, prev ? { ...prev, plan: plan ?? prev.plan, failedAt: Date.now() } : null);
  };
  try {
    const oauth = await credentials(claudeDir());
    if (!oauth?.accessToken) return fail('Not signed in — run `claude` to log in');
    const plan = planName(oauth);
    if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
      return fail('Sign-in expired — open Claude Code to refresh it', plan);
    }
    const res = await fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
    });
    if (res.status === 401 || res.status === 403) {
      return fail('Sign-in expired — open Claude Code to refresh it', plan);
    }
    if (!res.ok) return fail(res.status === 429 ? 'Rate limited — retrying later' : `HTTP ${res.status}`, plan);
    const j = await res.json();
    const windows = parseWindows(j);
    const spend =
      j?.spend?.enabled && j.spend.used
        ? {
            used: j.spend.used.amount_minor / 10 ** (j.spend.used.exponent ?? 2),
            currency: j.spend.used.currency ?? 'USD',
          }
        : null;
    setShared(SHARED_KEY, { plan, windows, spend, fetchedAt: Date.now(), failedAt: 0 });
    setShared(SHARED_ERR_KEY, windows.length ? null : 'No usage limits reported for this account');
  } catch (e) {
    fail(String(e?.message ?? e).slice(0, 200), prev?.plan);
  } finally {
    setShared(SHARED_REFRESHING_KEY, false);
  }
}

function isStale() {
  const cached = shared(SHARED_KEY);
  const last = Math.max(cached?.fetchedAt ?? 0, cached?.failedAt ?? 0);
  const wait = shared(SHARED_ERR_KEY) ? BACKOFF_MS : REFRESH_MS;
  return Date.now() - last > wait - 5000;
}

// Opened by the chip (props.popup) or by mod.open, which passes the overlay it is in.
function isPopup() {
  const p = props();
  return Boolean(p?.popup || p?.overlay);
}

function openPopup() {
  return openOverlay({
    mod: 'claude-usage',
    kind: 'popup',
    width: 380,
    height: 520,
    props: { popup: true },
  });
}

function statusIcon(name, text) {
  return h_flex()
    .gap(6)
    .items_center()
    .child(svg(`mods/workspace-chrome/${name}.svg`).size(13))
    .child(text);
}

// --- View ---------------------------------------------------------------

export default class ClaudeUsage extends View {
  init(_p, cx) {
    if (checking()) return;

    if (isPopup()) {
      this.mode = 'view';
      this.saving = false;
      this.handle = cx.focus_handle();
      this.dirInput = InputState.new({ placeholder: '~/.claude' });
      this.dirInput.set_value(readConfig().claudeDir ?? '');
      this.dirFocused = false;
      this.dirInput.on('focus', (_e, ctx) => {
        this.dirFocused = true;
        ctx.notify();
      });
      this.dirInput.on('blur', (_e, ctx) => {
        this.dirFocused = false;
        ctx.notify();
      });
      this.dirInput.on('submit', (_e, ctx) => this.save(ctx));
      this.handle.focus();
      // Show fresh numbers when the popup is the first thing to ask.
      if (isStale()) fetchUsage();
      return;
    }

    if (isStale()) fetchUsage();
    cx.timer.every(30 * 1000, () => {
      if (isStale()) fetchUsage();
    });
    // Reset countdowns tick without a fetch.
    cx.timer.every(60 * 1000, (ctx) => ctx.notify());
  }

  save(cx) {
    setShared(CFG_SHARED_KEY, { claudeDir: this.dirInput.value().trim() });
    this.mode = 'view';
    this.handle.focus();
    cx.notify();
    fetchUsage();
  }

  openSetup(cx) {
    this.dirInput.set_value(readConfig().claudeDir ?? '');
    this.mode = 'setup';
    this.dirInput.focus();
    cx.notify();
  }

  hint() {
    const mac = window()?.platform === 'macos';
    const mod = {
      cmd: mac ? '⌘' : 'Ctrl+',
      ctrl: mac ? '⌃' : 'Ctrl+',
      shift: mac ? '⇧' : 'Shift+',
      alt: mac ? '⌥' : 'Alt+',
      option: mac ? '⌥' : 'Alt+',
    };
    const b = keys().find((k) => k.section === 'global' && k.action === 'app.palette');
    const parts = b && b.keys.endsWith('--') ? [...b.keys.slice(0, -2).split('-'), '-'] : b?.keys.split('-');
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join('');
    return key ? `${key} commands` : 'commands';
  }

  renderChip(t) {
    const usage = shared(SHARED_KEY);
    const err = shared(SHARED_ERR_KEY);
    const refreshing = !!shared(SHARED_REFRESHING_KEY);

    let chipLabel = '';
    let chipColor = t.muted;
    let labelParts = null;
    if (usage?.windows?.length) {
      const find = (key) => usage.windows.find((w) => w.key === key);
      const five = find('five_hour');
      const week = find('seven_day');

      // The icon is an at-a-glance warning: the worst of every limit, shown or not.
      const worst = Math.max(...usage.windows.map((w) => w.pct));
      chipColor = usageWarning(worst) ?? t.muted;

      const segment = (name, w, showPct, showReset) => {
        if (!w || !(showPct || showReset)) return null;
        const color = usageWarning(w.pct) ?? t.muted;
        const parts = [{ text: name, color: t.dim }];
        if (showPct) parts.push({ text: ` ${Math.round(w.pct)}%`, color });
        if (showReset && w.resets)
          parts.push({ text: `${showPct ? ' ' : ' ↻'}${until(parseTime(w.resets))}`, color: t.dim });
        return parts;
      };
      const groups = [
        segment('5h', five, toggleOn(SHOW_5H_KEY, true), toggleOn(SHOW_5H_RESET_KEY)),
        segment('7d', week, toggleOn(SHOW_WEEK_KEY, true), toggleOn(SHOW_WEEK_RESET_KEY)),
      ].filter(Boolean);

      labelParts = [];
      groups.forEach((parts, i) => {
        if (i > 0) labelParts.push({ text: ' · ', color: t.muted });
        labelParts.push(...parts);
      });
      if (!labelParts.length) labelParts = null;
      if (!labelParts) chipLabel = '';
      if (err) chipColor = usageWarning(worst) ?? t.muted; // stale numbers stay as they were
    } else if (err) {
      chipLabel = 'err';
      chipColor = t.blocked;
    } else {
      chipLabel = '…';
    }

    let labelEl = h_flex().items_center().text_size(11.8);
    if (labelParts && labelParts.length) {
      for (const part of labelParts) {
        labelEl = labelEl.child(div().text_color(part.color).child(part.text));
      }
    } else if (chipLabel) {
      labelEl = labelEl.child(div().text_color(chipColor).child(chipLabel));
    }

    return h_flex()
      .id('claude-usage-chip')
      .gap(5)
      .items_center()
      .px(5)
      .py(2)
      .rounded(5)
      .text_color(chipColor)
      .hover((el) => el.bg(t.hover))
      .tooltip(err && !usage ? err : 'View Claude usage')
      .on_click(openPopup)
      .when(refreshing, (el) =>
        el.child(svg('mods/workspace-chrome/spinner.svg').size(12).flex_none().text_color(chipColor).spin(900)),
      )
      .when(!refreshing, (el) =>
        el.child(svg('mods/claude-usage/claude-glyph.svg').size(12).flex_none().text_color(chipColor)),
      )
      .child(labelEl);
  }

  renderBar(t) {
    const chip = this.renderChip(t);
    const palette = () =>
      div()
        .id('palette')
        .text_color(t.dim)
        .on_click(() => run('app.palette'))
        .child(this.hint());

    // Embedded mode: the layout puts the chip beside another status-bar mod.
    // Pass props.hint to also show the command-palette hint at the right edge.
    if (props()?.chip) {
      return h_flex()
        .size_full()
        .pl(4)
        .pr(8)
        .gap(6)
        .items_center()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .text_size(11.8)
        .text_color(t.muted)
        .child(chip)
        .when(Boolean(props()?.hint), (el) => el.child(div().flex_1()).child(palette()));
    }

    // Standalone mode: a full status bar with the machine/branch/agent summary plus the chip.
    const space = spaces().find((s) => s.active);
    const list = agents();
    const needs = list.filter((a) => a.status === 'blocked').length;

    return h_flex()
      .size_full()
      .px(14)
      .gap(16)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .text_color(t.muted)
      .child(statusIcon(space?.machine ? 'server' : 'monitor', space?.machine ?? 'This computer'))
      .when(Boolean(space?.branch), (el) => el.child(statusIcon('branch', space.branch)))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().size(6).rounded(3).bg(t.dim))
          .child(`${list.length} ${list.length === 1 ? 'agent' : 'agents'}`)
          .when(needs > 0, (el) =>
            el.child(
              div()
                .text_color(t.blocked)
                .child(`⚑ ${needs} ${needs === 1 ? 'needs' : 'need'} you`),
            ),
          ),
      )
      .child(div().flex_1())
      .child(chip)
      .child(palette());
  }

  renderSetup(t) {
    const label = (text) => div().pb(6).pt(12).text_size(11.5).text_color(t.dim).child(text);
    const button = (id, text, primary, onClick) =>
      h_flex()
        .id(id)
        .h(28)
        .px(10)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(11.5)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click(onClick)
        .child(text);
    const toggleRow = (id, text, key, defaultOn = false) => {
      const on = toggleOn(key, defaultOn);
      return h_flex()
        .justify_between()
        .items_center()
        .py(4)
        .child(div().text_size(12).text_color(t.muted).child(text))
        .child(
          h_flex()
            .id(id)
            .w(34)
            .h(18)
            .p(2)
            .rounded(9)
            .items_center()
            .bg(on ? t.accent : t.input)
            .when(on, (el) => el.justify_end())
            .when(!on, (el) => el.justify_start())
            .child(
              div()
                .size(14)
                .rounded(7)
                .bg(on ? t.accent_foreground : t.muted),
            )
            .on_click(() => setShared(key, !on)),
        );
    };

    return v_flex()
      .size_full()
      .min_h(0)
      .p(16)
      .bg(t.popover)
      .rounded(10)
      .overflow_hidden()
      .id('claude-setup')
      .track_focus(this.handle)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child('Claude Usage'))
      .child(div().pt(12).pb(6).text_size(11.5).text_color(t.dim).child('Status Bar'))
      .child(toggleRow('cl-5h', 'Show 5-hour usage', SHOW_5H_KEY, true))
      .child(toggleRow('cl-5h-reset', 'Show 5-hour reset countdown', SHOW_5H_RESET_KEY))
      .child(toggleRow('cl-week', 'Show weekly usage', SHOW_WEEK_KEY, true))
      .child(toggleRow('cl-week-reset', 'Show weekly reset countdown', SHOW_WEEK_RESET_KEY))
      .child(label('Claude config folder'))
      .child(
        Input.new(this.dirInput)
          .h(32)
          .px(10)
          .rounded(7)
          .border_1()
          .border_color(this.dirFocused ? t.accent : t.input)
          .bg(t.background)
          .text_size(12.5)
          .text_color(t.foreground),
      )
      .child(
        div()
          .pt(5)
          .text_size(10.5)
          .text_color(t.dim)
          .child('Optional. Defaults to ~/.claude. Uses Claude Code’s existing sign-in; nothing to paste.'),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .pt(14)
          .gap(6)
          .items_center()
          .child(div().flex_1())
          .child(
            button('cl-cancel', 'Cancel', false, (_e, cx) => {
              this.mode = 'view';
              this.handle.focus();
              cx.notify();
            }),
          )
          .child(button('cl-save', 'Save', true, (_e, cx) => this.save(cx))),
      );
  }

  renderDetails(t, overlay) {
    const usage = shared(SHARED_KEY);
    const err = shared(SHARED_ERR_KEY);
    const refreshing = !!shared(SHARED_REFRESHING_KEY);
    const fetchedAt = usage?.fetchedAt ? fmtClock(usage.fetchedAt) : null;

    const button = (id, text, onClick) =>
      h_flex()
        .id(id)
        .h(26)
        .px(9)
        .items_center()
        .rounded(6)
        .border_1()
        .border_color(t.input)
        .bg(t.raised)
        .text_color(t.foreground)
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(text);

    const windowBlock = (w) => {
      const pct = Math.max(0, Math.min(100, w.pct));
      const barColor = usageWarning(pct) ?? '#98c379';
      const resetMs = parseTime(w.resets);
      return v_flex()
        .px(16)
        .py(7)
        .gap(5)
        .child(
          h_flex()
            .justify_between()
            .items_center()
            .child(div().text_size(12).text_color(t.muted).child(w.label))
            .child(
              div()
                .text_size(12)
                .font_medium()
                .text_color(usageWarning(pct) ?? t.foreground)
                .child(`${Math.round(w.pct)}%`),
            ),
        )
        .child(
          div()
            .w_full()
            .h(5)
            .rounded(3)
            .bg(t.input)
            .child(
              div()
                .h_full()
                .rounded(3)
                .bg(barColor)
                .w(`${pct.toFixed(1)}%`),
            ),
        )
        .child(
          div()
            .text_size(11)
            .text_color(t.dim)
            .child(
              resetMs
                ? `Resets in ${until(resetMs)} · ${new Date(resetMs).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
                : 'No reset time',
            ),
        );
    };

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .rounded(10)
      .overflow_hidden()
      .id('claude-details')
      .track_focus(this.handle)
      .child(
        h_flex()
          .px(16)
          .pt(14)
          .pb(10)
          .items_center()
          .gap(8)
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child('Claude Usage'))
          .when(Boolean(usage?.plan), (el) =>
            el.child(div().px(6).py(1).rounded(5).bg(t.raised).text_size(10.5).text_color(t.muted).child(usage.plan)),
          )
          .child(div().flex_1())
          .when(refreshing, (el) =>
            el.child(svg('mods/workspace-chrome/spinner.svg').size(12).flex_none().text_color(t.muted).spin(900)),
          ),
      )
      .when(Boolean(err), (el) => el.child(div().px(16).pb(8).text_size(11).text_color(t.blocked).child(err)))
      .when(!usage && !err, (el) =>
        el.child(
          div()
            .px(16)
            .py(10)
            .text_size(12)
            .text_color(t.muted)
            .child(refreshing ? 'Loading usage…' : 'No usage data yet.'),
        ),
      )
      .children((usage?.windows ?? []).map(windowBlock))
      .when(Boolean(usage?.spend), (el) =>
        el.child(div().mx(16).mt(6).border_t(1).border_color(t.border)).child(
          h_flex()
            .justify_between()
            .px(16)
            .py(8)
            .child(div().text_size(12).text_color(t.muted).child('Extra usage spend'))
            .child(
              div()
                .text_size(12)
                .font_medium()
                .text_color(t.foreground)
                .child(`${usage.spend.used.toFixed(2)} ${usage.spend.currency}`),
            ),
        ),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .px(12)
          .pt(6)
          .pb(12)
          .gap(6)
          .items_center()
          .child(
            div()
              .flex_1()
              .text_size(10.5)
              .text_color(t.dim)
              .child(fetchedAt ? `Checked ${fetchedAt}` : ''),
          )
          .child(button('cl-configure', 'Configure', (_e, cx) => this.openSetup(cx)))
          .child(
            button('cl-refresh', refreshing ? 'Refreshing…' : 'Refresh', () => {
              if (!refreshing) fetchUsage();
            }),
          )
          .child(button('cl-close', 'Close', () => closeOverlay(overlay))),
      );
  }

  renderPopup(t) {
    const overlay = props()?.overlay;
    if (this.mode === 'setup') return this.renderSetup(t);
    return this.renderDetails(t, overlay);
  }

  render() {
    const t = theme();
    if (isPopup()) return this.renderPopup(t);
    return this.renderBar(t);
  }
}
