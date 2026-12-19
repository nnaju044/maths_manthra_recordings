/**
 * utils/dateFormat.js
 * Shared IST (Asia/Kolkata) presentation-only date formatting helpers.
 * MongoDB timestamps remain in UTC.
 */

function formatISTDateTime(value, fallback = '—') {
  if (!value) return fallback;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
}

function formatISTDate(value, fallback = '—') {
  if (!value) return fallback;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' });
}

module.exports = {
  formatISTDateTime,
  formatISTDate,
};
