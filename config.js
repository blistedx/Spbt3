/**
 * S.M. Badminton Tourney 3 · Central Tournament Configuration
 * Single source of truth for both Node.js backend and browser frontend.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TOURNEY_CONFIG = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return {
    tournamentName: 'S.M. Badminton Tourney 3',
    shortName: 'SM Tourney 3',
    season: 'Season 2',
    year: 2027,
    dates: '15–17 Jan 2027',
    registrationDeadlineIso: '2027-01-07T23:59:59+05:30',
    tournamentStartIso: '2027-01-15T08:00:00+05:30',
    ageCutoffDate: '1st January 2027',
    subtitle: "Men's Doubles · Season 2",
    venue: 'Suryodaya Park Court',
    courtsCount: 1,
    courtName: 'Court 1',
    regIdPrefix: 'SM2',
    entryFee: '1000',
    categories: [
      { name: 'Below 35', status: 'ACTIVE', fee: '1000', maxPairs: '32', winnerPrize: '7100', runnerUpPrize: '2500', prizeExtra: '+ Trophy' },
      { name: 'Above 35', status: 'ACTIVE', fee: '1000', maxPairs: '32', winnerPrize: '7100', runnerUpPrize: '2500', prizeExtra: '+ Trophy' }
    ],
    maxPairsPerCategory: 32,
    statCategories: '02',
    statPlayers: '50+',
    statDays: '03',
    rules: {
      reportingMinutes: 30,
      walkoverGraceMinutes: 15,
      reportingText: 'Both players must report at the official Suryodaya Park desk at least 30 minutes prior to their scheduled match fixture.',
      walkoverText: 'A 15-minute grace period after the official match call is allowed. If a pair fails to report on court within 15 minutes, an automatic walkover is awarded to the opposing team.'
    },
    contact: {
      phone: '9984418529',
      whatsappUrl: 'https://wa.me/919984418529',
      email: 'blistedx@gmail.com',
      superadmin: 'Abhishek Shukla'
    },
    upi: {
      id: 'hemantkalra2006-2@okhdfcbank',
      name: 'Hemant Kalra',
      qrUrl: '/qr_code.png?v=2'
    }
  };
});
