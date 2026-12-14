#!/usr/bin/env node

// Whether a certificate validated by DNS covers every custom domain of an environment file (DOMAINS, written by the
// installer as `<service>:<host>,...`), read from ACM of the rack's account with the role the `secrets` job of
// install-product.yml assumed. It runs before the app is created: the first deploy of a domain that no such
// certificate covers makes a Convox v2 rack ask ACM for one validated by email, which nobody answers.
// The pipelines' Convox token cannot list a rack's certificates (`convox certs` is a rack's command), so ACM is read
// instead. A rack whose account has not deployed the role (cloudformation/install-role.yaml: the step that assumes it
// goes on without credentials for an environment with nothing to provision) is not checked: a warning.
//
//   ENV_FILE_CONTENT=<base64> node scripts/check-certs.mjs
import { pathToFileURL } from 'node:url'
import { parseEnvFile } from './env-file.mjs'
import { awsCli } from './provision-aws.mjs'

/** The hosts of DOMAINS, in its order. */
export const domainHosts = ({ DOMAINS: domains = '' }) =>
  domains
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => entry.slice(entry.indexOf(':') + 1).trim())

const covers = (name, host) =>
  name === host || (name.startsWith('*.') && host.slice(host.indexOf('.') + 1) === name.slice(2))

/**
 * The hosts that no certificate covers, by a name or a wildcard; `certificates` are the issued ones validated by DNS,
 * each as the list of its names.
 */
export const uncoveredHosts = (hosts, certificates) =>
  hosts.filter((host) => !certificates.some((names) => names.some((name) => covers(name, host))))

/** The names of each issued certificate of the account whose every name is validated by DNS. */
export const dnsCertificates = (aws) =>
  (aws.json(['acm', 'list-certificates', '--certificate-statuses', 'ISSUED']).CertificateSummaryList ?? [])
    .map(({ CertificateArn }) => aws.json(['acm', 'describe-certificate', '--certificate-arn', CertificateArn]).Certificate)
    .filter(({ DomainValidationOptions: options = [] }) => options.every((option) => option.ValidationMethod === 'DNS'))
    .map(({ DomainName, SubjectAlternativeNames = [] }) => [...new Set([DomainName, ...SubjectAlternativeNames])])

/**
 * Checks the environment's custom domains: undefined when there is nothing to check, a warning when the rack's
 * account cannot be read; it throws, naming the hosts and the way out, when a host has no certificate.
 */
export const checkCerts = (config, aws) => {
  const hosts = domainHosts(config)
  if (hosts.length === 0) {
    return undefined
  }
  if (!aws.tryJson(['sts', 'get-caller-identity'])) {
    return `The certificates of ${config.CONVOX_RACK} are not checked: its account has not deployed cloudformation/install-role.yaml, so the install holds no credentials there. Before the first deploy, ACM must hold a certificate validated by DNS for ${hosts.join(', ')}`
  }
  const missing = uncoveredHosts(hosts, dnsCertificates(aws))
  if (missing.length > 0) {
    throw new Error(
      `No certificate validated by DNS covers ${missing.join(', ')} in the account of ${config.CONVOX_RACK}: ` +
        'request one per host in ACM of that account and region with validation method DNS (not `convox certs generate`, ' +
        'which asks for email validation), add the CNAME records ACM gives to the zone, and install again once it is Issued'
    )
  }
  return undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = parseEnvFile(Buffer.from(process.env.ENV_FILE_CONTENT ?? '', 'base64').toString('utf8'))
    const warning = checkCerts(config, awsCli())
    if (warning) {
      console.log(`::warning::${warning}`)
    }
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
