const names = require('../../../shared/demo-names.json');

// The alternate developer fixture uses numbered logins and key files.
const devAdmin = { email: 'admin@medshare.test', fullName: names.admin1 };
const devStaff = [
  names['doctor.cardio1'], names['doctor.onco1'], names['doctor.cardio2'],
  names.radiologist1, names['doctor.onco2'], names['nurse.cardio1'],
  names['nurse.cardio2'], names.radiologist2, names.pediatrician1,
  names.pediatrician2, names['staff.general1'], names['staff.general2'],
  names['disabled.staff'], 'Nguyễn Thảo Vy', 'Hà Quang Vinh',
].map((fullName, index) => ({
  email: `staff${String(index + 1).padStart(2, '0')}@medshare.test`,
  fullName,
}));

module.exports = { devAdmin, devStaff };
