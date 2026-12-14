import names from '../../shared/demo-names.json';

// Preserve the mock login aliases, IDs and their existing document memberships.
export const demoNames = Object.freeze({
  riley: names['doctor.cardio1'],
  alex: names['doctor.onco1'],
  jamie: names.radiologist1,
  sam: names['doctor.cardio2'],
  admin: names.admin1,
});
