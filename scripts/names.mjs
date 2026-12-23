// The names the workflows' scripts check their inputs against. A module of its own, importing nothing: a script that
// is run (provision-logging.mjs) and a module that imports it (prepare-app.mjs) both read them, and an import of
// prepare-app.mjs from the script run would wait on that script forever (a cycle under a top-level await, PMC-7444).
export const ENVIRONMENT_NAME = /^[a-z](?:[a-z0-9-]{0,39}[a-z0-9])$/
export const PRODUCT_NAME = /^[a-z][a-z0-9-]*$/

/**
 * Where the environment file of a product can be in atex-products/mytype. Its products move from apps/ to subscription/
 * and content/, each at its own time, and older branches keep apps/ (PMC-7494): the folder of a product is the first of
 * these that holds its package.json, else apps/. The jobs that run on a checkout of the branch hold no code of this
 * repository, so product-pipeline.yml, install-product.yml and destroy-product.yml look for it with the same list.
 */
export const environmentFiles = (product, environment) =>
  ['subscription', 'content', 'apps'].map((folder) => `${folder}/${product}/deploy/${environment}.env`)
