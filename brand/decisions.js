'use strict';

const QWatchDecisions = (() => {
  function integer(value, max) {
    if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError('Outside the allowed range');
  }

  function sponsorResult({orders, margin, funded, staffing}) {
    integer(orders, 10); integer(margin, 100); integer(funded, 10); integer(staffing, 1000);
    const cost = 4 * funded + staffing;
    return {net:orders * margin - cost, breakEven:margin ? Math.ceil(cost / margin) : null};
  }

  return {sponsorResult};
})();

if (typeof module !== 'undefined') module.exports = QWatchDecisions;
