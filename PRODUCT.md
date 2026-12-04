# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Existing project, not greenfield. Express 5 serves `public/` statically; pages are plain HTML + vanilla JS (`public/app/*.js`) + Tailwind 3 compiled from `src/styles/tailwind.css` (`npm run build:css`) plus hand-written CSS (`glass.css`, `dashboard.css`, …). No frontend framework or bundler. The redesign keeps this stack (technical constraint for this round, not a brand commitment).

## Product

溪语 AI (SuQing AI) — open-source, self-hosted AI companion framework. The companion ("她", default persona 苏晴) has her own continuous memory, diary, daily schedule and sleep hours, 10-dimension emotional state, relationship stage, a digital wardrobe with try-on, and virtual dating. She talks to the user mainly through WeChat (iLink binding) and optionally an in-browser chat room (`/app/playground.html`).

Distinct mechanism: she is not a Q&A bot; she lives a life with rhythms (sleeps, writes diary, picks her own outfit at 07:30, reaches out proactively) and the system enforces product red lines in deterministic code, not by model goodwill.

## Users

Primary: technically capable individuals who self-host one companion for themselves (confirmed 2026-12-01). They chat with her daily in WeChat; the web console is a frequent, personal tool used on both phone and desktop.

Jobs on the web console (`/app/dashboard.html`):
- glance at how she is right now: mood, relationship stage and affection (/100), what she is doing, today's outfit, whether she misses you;
- tune companion behavior: persona, sleep schedule, proactive-message frequency, silent mode, stickers, voice, long-term memory toggles, attachment style;
- enter her life artifacts: diary, memories, wardrobe/try-on, dating theatre, stickers, Douyin studio, plugins;
- configure model providers (chat / vision / image / ASR / TTS / embedding);
- account actions: rebind WeChat, reset, delete companion.

Secondary surfaces (later rounds): landing page, auth/setup/create flows, playground chat, diary, memories, stickers, studio. Admin and debug pages are out of scope.

## Constraints and commitments

- Product name 溪语 AI / Xiyu AI and existing logo assets stay (product facts).
- Product language: Simplified Chinese primary, English via `i18n.js` / `dashboard.i18n.js` (`data-i18n` keys must keep working).
- Light and dark themes both exist today (`theme.js`, `data-theme` on `<html>`); keep both working.
- Existing element IDs and `data-*` hooks are the contract with `dashboard.js`; restyling must not break them.
- Red lines visible in UI copy: safe mode for suspected minors (non-dismissable banner), crisis handling, no NSFW selling points.
- Undecided: whether pink, the anime illustration style, or the "glass" theme naming are brand commitments. User did not pin them (2026-12-01); treat as replaceable.

## Voice

Warm, restrained, second-person about "她"; never calls the person "用户". Short, concrete UI copy.
