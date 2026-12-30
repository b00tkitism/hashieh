// lib0 keeps the Date.now that it finds when it loads, so import this first.
// Awareness then sees the time that a test lets pass.
const real = Date.now;
let passed = 0;
Date.now = () => real() + passed;

export const pass = ms => {
  passed += ms;
};
