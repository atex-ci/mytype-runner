// The names the workflows' scripts check their inputs against. A module of its own, importing nothing: a script that
// is run (provision-logging.mjs) and a module that imports it (prepare-app.mjs) both read them, and an import of
// prepare-app.mjs from the script run would wait on that script forever (a cycle under a top-level await, PMC-7444).
export const ENVIRONMENT_NAME = /^[a-z](?:[a-z0-9-]{0,39}[a-z0-9])$/
export const PRODUCT_NAME = /^[a-z][a-z0-9-]*$/
