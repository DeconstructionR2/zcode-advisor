import pkg from '../../package.json' with { type: 'json' }

// package.json is the only place the version is written by hand.
export const version: string = pkg.version
