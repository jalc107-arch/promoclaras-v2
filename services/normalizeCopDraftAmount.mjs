// Only normalize complete Colombian thousands groups (up to 12 digits).
// Leave other input untouched so each draft field retains its own validation.
export function normalizeCopDraftAmount(value) {
 return /^[1-9]\d{0,2}(?:\.\d{3}){1,3}$/.test(value) ? value.replaceAll('.', '') : value;
}
