import { buildChangedCheckout } from './builders'

/** The dirty checkout of `feat` the Verify step tests change, spread into each test's own copy. */
export const changed = buildChangedCheckout()
/** A Verify config with two always commands and two overlapping docs rules. */
export const config = { always: [['lint'], ['docs']],
  rules: [{ paths: ['docs/**'], run: ['docs'] }, { paths: ['docs/**', 'src/**'], run: ['second'] }] }
