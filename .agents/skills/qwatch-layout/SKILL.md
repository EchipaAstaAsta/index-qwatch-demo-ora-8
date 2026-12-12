---
name: qwatch-layout
description: Preserve QWATCH’s visual identity while improving responsive navigation, page layout, arcade games, quest embeds and organizer workflows.
---

# Working on QWATCH surfaces

## Read the existing composition first

Capture the role picker, fan hero, Map, Quests, Games, quest dialog and Operations with the same viewport and role before and after the edit. The black field, Q mark, green buttons, lime hero, angular silhouettes, Anton display face, Montserrat text and their fallbacks belong together. Keep the sky, headline rhythm, original map and game silhouettes. Operations has its own denser admin palette. Do not transplant it into the fan experience.

## Layout targets (check the implementation; do not assume these already exist)

- Use `brand/qwatch.css` for common tokens and controls. Keep the artwork full bleed. Place the role decision after the introduction, before the steps. Keep Map, Quests, Games in that order.
- Size against the real viewport. Never scale the app like a phone screenshot. Start from `.maphead`: Back, title, then actions. Allow a second row, at least 64px header height, 16–48px fluid gutters, 8/12/16/24px spacing and 44px targets plus safe areas. Let the content pane scroll; preserve the map transform and pointer anchor.
- Below 900px keep the map sheet; from 900px reserve a 380px side pane. Test both sides of 600 and 1000px gallery breaks. Give cards equal illustration space, a readable objective and actual mode, duration and score. Keep artwork distinct, not just recolored.
- Separate the gallery (up to 1280px) from a centered game (up to 460 × 860). A quest owns its instructions and exit. Give its iframe remaining space, not a fixed minimum that clips the bottom row. On short landscape scroll the controls, never a touch canvas.

## Interactions and state

Use one history entry per surface. Back from Games restores its caller, including quest selection, list offsets and focus. On expiry choose a useful heading or control instead. Remove hidden surfaces from tab order. Release frames, callbacks, pointer capture and listeners on exit. Accept messages only from the active same-origin frame and run. Finish once. Keep local arcade rewards, simulated quests and server vouchers distinct.

Check keyboard launch, play, Replay, Escape through nested dialogs and focus return. Use native buttons for single actions. Provide non-drag alternatives and a text equivalent for color, icons and charts. Keep essential play cues with reduced motion. Check empty, pending, timeout, retry, paused, zero, stale, offline, redeemed and rejected states. Preserve edits and focus during refresh. Keep synthetic signals labeled. Do not load remote resources for live challenges or send camera frames to visitors.

## Evidence

Compare 320×568, 375×667, 390×844, 768×1024, 844×390, 1024×768 and 1365×768, 200% zoom and narrow breakpoint edges. Check contrast, focus visibility, scroll reach, map drag/pinch, game controls and error recovery. Record local interaction delay and layout movement with browser and conditions, not as field metrics. Use synthetic camera input unless permission is explicit.

Optional design reading: [Impeccable layout assessment](https://github.com/pbakaus/impeccable/blob/d5d8b7526ed8818e8715ae446ed60dc3d949c900/.agents/skills/impeccable/reference/layout.md). Read only; the wider pack invokes an external launcher and is not part of this project.
