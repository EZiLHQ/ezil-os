// premium-benefits-chip.js — EZiL-authored. Not Puter code.
//
// The "Upgrade" control beside the Code and Browser window controls (Premium benefits on Standard billing, a staging
// switch on the server). It ONLY opens Settings → Billing in this desktop (the caller's `open`, the registry's
// authenticated launch); the person activates there with Billing's own button. It never activates, quotes or pays.
//
// Two placements per window, one visible at a time (premium-benefits-chip.css):
//   - windowed: the last child of the window head, right after the traffic lights (close / minimise / expand);
//   - full view: in the control strip, beside the drawer's notch (Show desktop / Restore / Close live in its tray).
//
// Visible only while the server says 'eligible' (`billing.premiumBenefitsState`: database reads only, asked once per
// document). Billing's own summary then drives it (`PREMIUM_BENEFITS_EVENT`, tabs/billing.js): 'active' or no block
// (the switch off) hides every chip at once. A host-owned assignment desktop and any embedded frame get none.
import trpc from './Settings/trpc.js';
import { payload as bootPayload } from '../session.js';
import { assignmentWorkDesktop } from '../assignment-video/work-protocol.js';

const PHASE = 'ezil-os:ui/premium-benefits-chip';
export const PREMIUM_BENEFITS_EVENT = 'ezil:premium-benefits-changed';
export const CHIP_LABEL = 'Upgrade';
const CHIP_NAME = 'Upgrade: Premium benefits at your Standard price';
const CHIP_TITLE = 'Premium benefits at your Standard price. Opens Billing; nothing is charged.';

/** undefined = not asked yet; null = nothing to offer; else the server's state. */
let known;
let asking = null;
const chips = new Set();

function sync () {
    for ( const chip of chips ) {
        if ( ! chip.isConnected ) { chips.delete(chip); continue; }
        chip.hidden = known !== 'eligible';
    }
}

/** What the server said: 'eligible' shows every chip; 'active', null or anything else hides them. */
export function set_premium_benefits_state (state) {
    known = state === 'eligible' || state === 'active' ? state : null;
    sync();
}

export function premium_benefits_state () { return known; }

function billing_enabled () {
    try { return bootPayload()?.features?.billing === true; } catch { return false; }
}

function ask () {
    if ( asking ) return asking;
    if ( ! billing_enabled() ) { set_premium_benefits_state(null); return Promise.resolve(); }
    asking = Promise.resolve(trpc.query('billing.premiumBenefitsState'))
        .then(result => { set_premium_benefits_state(result?.ok ? result.data?.state ?? null : null); })
        .catch(() => { set_premium_benefits_state(null); })
        .finally(() => { asking = null; });
    return asking;
}

let listening = false;
function listen () {
    if ( listening || typeof window === 'undefined' ) return;
    listening = true;
    window.addEventListener(PREMIUM_BENEFITS_EVENT, event => set_premium_benefits_state(event?.detail?.state ?? null));
}

/**
 * Put the Upgrade chip on one Code or Browser window. `open` opens Settings → Billing focused on the activation
 * (registry.js `openPremiumBenefits`). Returns the chips, or null when this document must not show one.
 */
export function attach_premium_benefits_chip (el_window, { open } = {}) {
    if ( ! el_window || typeof open !== 'function' ) return null;
    // The host owns an assignment desktop's controls (feedback.js does the same); an embedded shell is someone's page.
    if ( window.is_embedded || assignmentWorkDesktop(window) ) return null;
    listen();
    const make = (placement) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `ezil-premium-chip ezil-premium-chip-${placement}`;
        chip.textContent = CHIP_LABEL;
        chip.title = CHIP_TITLE;
        chip.setAttribute('aria-label', CHIP_NAME);
        chip.dataset.role = 'premium-benefits-chip';
        chip.hidden = known !== 'eligible';
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            try {
                open();
            } catch ( err ) {
                console.error(`[${PHASE}] open Billing threw`, err);
            }
        });
        chips.add(chip);
        return chip;
    };
    const head = el_window.querySelector(':scope > .window-head');
    const in_head = head ? make('head') : null;
    if ( in_head ) head.append(in_head);
    const in_strip = make('strip');
    el_window.append(in_strip);
    if ( known === undefined ) void ask();
    else sync();
    return { head: in_head, strip: in_strip };
}

/** Tests only: forget the server's answer. */
export function _reset_premium_benefits_chip_for_tests () {
    known = undefined;
    asking = null;
    chips.clear();
}
