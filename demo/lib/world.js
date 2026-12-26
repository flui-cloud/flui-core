'use strict';
// The one simulated company of the demo: ids fixed at build time, so links in
// `try/catalogue.json` open the same pages in every copy.
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const CLUSTER = id(1);
const MASTER = id(2);
const PROJECT = id(3);
const USER_KEY_NAME = 'Agent on this computer';

const MIB = 1024 ** 2;
const NAMESPACE = 'p-shop';

/** `example` is the application of the same name in the example world. */
const APPS = [
  {
    id: id(101),
    example: 'example-app-1',
    slug: 'storefront',
    name: 'Storefront',
    project: true,
    category: 'user',
    port: 3000,
    copies: 2,
    cpuM: 150,
    memMb: 448,
    limitMb: 896,
    workload: 'deployment',
    exposure: 'public',
  },
  {
    id: id(102),
    example: 'example-app-2',
    slug: 'api',
    name: 'API',
    project: true,
    category: 'user',
    port: 8080,
    copies: 2,
    cpuM: 200,
    memMb: 384,
    limitMb: 768,
    workload: 'deployment',
    exposure: 'internal',
  },
  {
    id: id(104),
    example: 'example-app-4',
    slug: 'worker',
    name: 'Worker',
    project: true,
    category: 'user',
    port: 8081,
    copies: 1,
    cpuM: 100,
    memMb: 320,
    limitMb: 384,
    workload: 'deployment',
    exposure: 'internal',
  },
  {
    id: id(103),
    example: 'example-app-3',
    slug: 'postgres',
    name: 'Postgres',
    project: false,
    category: 'user',
    port: 5432,
    copies: 1,
    cpuM: 400,
    memMb: 1536,
    limitMb: 3072,
    workload: 'statefulset',
    exposure: 'internal',
  },
];

/** Net monthly prices in euro, read on 25 December 2026. */
const SERVER_TYPES = [
  { id: 1, name: 'cx23', cores: 2, memory: 4, disk: 40, net: 5.99 },
  { id: 2, name: 'cx33', cores: 4, memory: 8, disk: 80, net: 8.99 },
  { id: 3, name: 'cx43', cores: 8, memory: 16, disk: 160, net: 16.49 },
];

module.exports = {
  id,
  CLUSTER,
  MASTER,
  PROJECT,
  USER_KEY_NAME,
  MIB,
  NAMESPACE,
  APPS,
  SERVER_TYPES,
};
