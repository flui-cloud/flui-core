import { COMPONENT_DATA_FACTS } from './component-facts';

describe('what a copied WordPress is told of its address', () => {
  const { address } = COMPONENT_DATA_FACTS['wordpress-composed/web'];

  it.each([
    ["define('WP_HOME', 'https://a.example.org');", true],
    ['define( "WP_HOME", "https://a.example.org" );', true],
    [
      "define('X', 'https://a.example.org'); define('WP_HOME', 'https://a.example.org');",
      true,
    ],
    ["/* WP_HOME is in the database */ define('WP_DEBUG', true);", false],
    ["// define('WP_HOME', 'https://a.example.org');", false],
    ["define('WP_DEBUG', true); # define('WP_HOME', 'x');", false],
    ["define('WP_SITEURL', 'https://a.example.org');", false],
    ['', false],
  ])('knows whether %s sets where it is', (text, isIn) => {
    expect(address.isIn('WP_HOME', text)).toBe(isIn);
  });

  it('sets both, each on its own', () => {
    expect(
      address.settings.map((s) => address.write(s, 'https://a.example.org')),
    ).toEqual([
      "define('WP_HOME', 'https://a.example.org');",
      "define('WP_SITEURL', 'https://a.example.org');",
    ]);
  });
});
