const { execFile } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);
const path = require("path");

module.exports = (env, options) => {
	const { mode = "development" } = options;

	const main = {
		mode,
		context: __dirname,
		entry: {
			main: "./src/main.js",
		},
		output: {
			clean: true,
			path: path.resolve(__dirname, "dist"),
			filename: "[name].js",
			chunkFilename: "[name].js",
		},
		module: {
			rules: [
				{
					test: /\.m?js$/,
					use: [
						{
							loader: 'babel-loader',
							options: {
								// Math.pow cannot accept BigInts used by TOML.
								presets: [['@babel/preset-env', { exclude: ['@babel/plugin-transform-exponentiation-operator'] }]],
							},
						},
					],
				}
			],
		},
		plugins: [
			{
				apply: (compiler) => {
					compiler.hooks.afterEmit.tapPromise('pack-zip', async (compilation) => {
						if (compilation.errors.length || (mode !== 'production' && !env?.pack)) return;
						const { stdout } = await run(process.execPath, [path.resolve(__dirname, 'dev/pack-zip.js')], { cwd: __dirname });
						console.log(stdout.trim());
					});
				}
			}
		],
	};

	return [main];
};
