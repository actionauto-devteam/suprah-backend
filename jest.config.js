module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.test.ts', '**/src/tests/**/*.test.ts', '**/src/**/__tests__/**/*.test.ts'],
    // These files use node:test, not Jest.
    testPathIgnorePatterns: [
      '/node_modules/',
      '/tests/unit/',
      '/src/services/dealDesk/__tests__/',
      '/src/services/transfers/__tests__/',
    ],
    moduleFileExtensions: ['ts', 'js', 'json', 'node'],
    roots: ['<rootDir>/src', '<rootDir>/tests'],
    transform: {
        '^.+\\.ts$': 'ts-jest',
    },
    setupFiles: ['<rootDir>/tests/jest-env.cjs'],
    setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
    testTimeout: 60000,
};
