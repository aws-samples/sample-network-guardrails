// Tests are written in TypeScript and compiled by `npm run build` (tsc) into dist/.
// Jest runs the compiled JavaScript, so no TypeScript transformer is needed.
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/dist/test'],
  testMatch: ['**/*.test.js'],
  testTimeout: 60000,
};
