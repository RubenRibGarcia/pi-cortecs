import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

export default tseslint.config(
	{
		ignores: ["node_modules/**", ".tmp/**", "*.tgz"],
	},
	{
		files: ["**/*.js"],
		...js.configs.recommended,
	},
	{
		files: ["**/*.ts"],
		extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked, tseslint.configs.stylisticTypeChecked],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			// The extension parses arbitrary Cortecs JSON; `unknown`-first narrowing is enforced at
			// the boundary, so quiet the rules that only fire on reading the resulting shapes.
			"@typescript-eslint/no-base-to-string": "error",
			"@typescript-eslint/no-floating-promises": "error",
			"@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
		},
	},
	prettier,
	{
		// Test doubles and stubs must present the host's async signatures even when a given
		// implementation has nothing to await (a sync stub would not type-check as the host API).
		files: ["test.ts", "test-host-stub.ts"],
		rules: {
			"@typescript-eslint/require-await": "off",
		},
	},
);
