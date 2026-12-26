'use strict';
const { join } = require('node:path');

// Both come with the Nest CLI, which builds Core itself.
const tool = (name) =>
  require.resolve(name, {
    paths: [require.resolve('@nestjs/cli/package.json')],
  });
const webpack = require(tool('webpack'));

const root = join(__dirname, '..');
const stub = join(__dirname, 'lib/no-framework.js');

/** Core's example world on its own, in one file, for the demo's measurements and log lines. */
const config = {
  mode: 'production',
  target: 'node22',
  entry: join(__dirname, 'world.entry.ts'),
  output: {
    path: process.env.WORLD_OUT || join(__dirname, 'dist'),
    filename: 'world.js',
    libraryTarget: 'commonjs2',
  },
  resolve: {
    extensions: ['.ts', '.js'],
    alias: {
      src: join(root, 'src'),
      '@nestjs/common': stub,
      '@nestjs/swagger': stub,
      '@nestjs/config': stub,
      '@nestjs/typeorm': stub,
      typeorm: stub,
      'class-validator': stub,
      'class-transformer': stub,
    },
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        loader: tool('ts-loader'),
        options: {
          transpileOnly: true,
          configFile: join(root, 'tsconfig.json'),
        },
      },
    ],
  },
  optimization: { minimize: false },
};

webpack(config, (error, stats) => {
  const failed =
    error ??
    (stats.hasErrors() ? stats.toString({ all: false, errors: true }) : null);
  if (!failed) return;
  console.error(failed);
  process.exitCode = 1;
});
