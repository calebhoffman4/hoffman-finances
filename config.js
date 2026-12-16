// Hoffman Finances — site configuration.
//
// clientId: the Google OAuth Client ID (Web application) from Google Cloud
// Console. It is a PUBLIC client identifier, not a secret — Google enforces
// access through the finance sheet's own sharing settings, so only Google
// accounts the sheet is shared with can read or write anything.
//
// See README.md for the one-time setup steps to create this Client ID.
window.FINANCE_CONFIG = {
  clientId: "PASTE_GOOGLE_OAUTH_CLIENT_ID",
  spreadsheetId: "1bJUfoHEe2QjE7dOOLQsaSDOvtQsahAaapn8ANnPXG5g"
};
