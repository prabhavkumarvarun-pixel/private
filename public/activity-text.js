'use strict';
// What each activity entry says, with an icon. Used by the admin console and the platform page.
(() => {
const fmtQty = (n) => String(Math.round(n * 100) / 100);
const money = (n) => Number(n).toFixed(2);
function activityText(e) {
  const wk = e.week ? ` (week of ${new Date(e.week + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })})` : '';
  const items = (n) => `${n} item${n === 1 ? '' : 's'}`;
  switch (e.type) {
    case 'add': return ['➕', `added ${e.item} × ${fmtQty(e.to)}`];
    case 'change': return ['✏️', `changed ${e.item}: ${fmtQty(e.from)} → ${fmtQty(e.to)}`];
    case 'remove': return ['➖', `removed ${e.item}${e.from != null ? ` (was ${fmtQty(e.from)})` : ''}`];
    case 'line-note': return ['📝', e.note ? `noted on ${e.item}: “${e.note}”` : `removed the note on ${e.item}`];
    case 'note': return ['📝', e.note ? `wrote a note for the owner: “${e.note}”` : 'removed the note for the owner'];
    case 'clear': return ['🧹', `cleared the board (${items(e.n)})`];
    case 'send': return ['📤', `sent the list, ${items(e.n)}${wk}`];
    case 'edit-sent': return ['✏️', `changed a sent list${e.sentBy ? ` from ${e.sentBy}` : ''}, now ${items(e.n)}${wk}`];
    case 'delete-sent': return ['🗑', `deleted a sent list${e.sentBy ? ` from ${e.sentBy}` : ''} (${items(e.n)})${wk}`];
    case 'restore-sent': return ['↩️', e.lists ? `brought back ${e.n} cleared list${e.n === 1 ? '' : 's'}${wk}` : `brought back a deleted list (${items(e.n)})${wk}`];
    case 'clear-sent': return ['🗑', `cleared the list: ${e.n} sent list${e.n === 1 ? '' : 's'} removed${wk}`];
    case 'delivery': return [e.status === 'ok' ? '✅' : e.status === 'missing' ? '❌' : e.status === 'short' ? '⚠️' : '↩️',
      e.status === 'ok' ? `${e.item} arrived` : e.status === 'missing' ? `${e.item} missing from the delivery, added to the next order` : e.status === 'short' ? `${e.item} short: ${fmtQty(e.got)} of ${fmtQty(e.ordered)} came` : `cleared the delivery mark on ${e.item}`];
    case 'items-restored': return ['📦', `brought back ${e.n} item${e.n === 1 ? '' : 's'} from the archived version 1.0 list`];
    case 'receipt-added': return ['📸', `added a receipt photo${wk}`];
    case 'receipt-removed': return ['🗑', `removed a receipt photo${wk}`];
    case 'items-imported': return ['📥', `added ${e.added} item${e.added === 1 ? '' : 's'}${e.updated ? ` and updated ${e.updated}` : ''} to the inventory ${e.how === 'manual' ? 'by hand' : 'from a file'}`];
    case 'item-added': return ['🆕', `added “${e.item}” to the item list`];
    case 'item-changed': return ['✏️', `changed “${e.item}” in the item list${e.changes ? ` (${e.changes})` : ''}`];
    case 'business-registered': return ['🎉', `registered ${e.name || 'the business'} on Supply List`];
    case 'item-removed': return ['🗂', `removed “${e.item}” from the item list`];
    case 'price': return ['🏷', e.price == null ? `cleared the price of ${e.item}${wk}` : `set the price of ${e.item} to ${money(e.price)}${wk}`];
    case 'spend': return ['💵', e.amount == null ? `cleared the amount paid${wk}` : `entered ${money(e.amount)} as the amount paid${wk}`];
    case 'bought': return [e.value ? '🛒' : '↩️', e.value ? `marked ${e.item} as bought${wk}` : `marked ${e.item} as not bought${wk}`];
    case 'supplier': return ['🚚', {
      added: `added the supplier ${e.name}`, removed: `removed the supplier ${e.name}`,
      changed: e.was ? `renamed the supplier ${e.was} to ${e.name}` : `changed the supplier ${e.name}`,
    }[e.what] || `changed the supplier ${e.name}`];
    case 'settings': return ['⚙️', {
      about: 'changed the About page',
      brand: 'changed the brand colour or logo',
      whatsapp: e.value ? `set the WhatsApp number to ${e.value}` : 'removed the WhatsApp number',
      'order-day': e.value ? `set the order day to ${e.value}` : 'turned off the order day',
      reminders: e.value ? `set order reminders to ${e.value} hour${e.value === 1 ? '' : 's'} before` : 'turned off order reminders',
    }[e.what] || 'changed the settings'];
    case 'signed-in': return ['🔑', e.role === 'owner' ? 'signed in to the admin console' : `signed in to the staff app${e.username ? ` (@${e.username})` : ''}`];
    case 'staff-registered': return ['🙋', `made a staff account${e.username ? ` (@${e.username})` : ''}`];
    case 'staff-joined': return ['🤝', `joined the business with its ID${e.username ? ` (@${e.username})` : ''}`];
    case 'staff-account': return ['👤', {
      added: `added a staff account for ${e.staff}`, suspended: `suspended ${e.staff}'s account`, reactivated: `reactivated ${e.staff}'s account`,
      password: `set a new password for ${e.staff}`, deleted: `removed ${e.staff}'s account`,
    }[e.what] || `changed ${e.staff}'s account`];
    case 'staff-support': return ['🛟', {
      suspended: `suspended ${e.staff}'s account`, reactivated: `reactivated ${e.staff}'s account`, password: `set a new password for ${e.staff}`,
      'moved-out': `moved ${e.staff} to ${e.to}`, 'moved-in': `moved ${e.staff} here${e.from ? ` from ${e.from}` : ''}`, deleted: `deleted ${e.staff}'s account`,
    }[e.what] || `changed ${e.staff}'s account`];
    default: return ['•', e.type];
  }
}
if (typeof window !== 'undefined') window.activityText = activityText;
if (typeof module !== 'undefined') module.exports = activityText; // the server searches the same words
})();
