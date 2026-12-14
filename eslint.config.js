import eslintReact from "@eslint-react/eslint-plugin";
import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import { defineConfig } from "eslint/config";
import arrayFunc from "eslint-plugin-array-func";
import oxlint from "eslint-plugin-oxlint";
import perfectionist from "eslint-plugin-perfectionist";
import reactHooks from "eslint-plugin-react-hooks";
import sonarjs from "eslint-plugin-sonarjs";
import unicorn from "eslint-plugin-unicorn";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
	{
		ignores: ["*.config.ts", "steam-deck-api.d.ts"],
	},

	{
		files: ["**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
		plugins: { js },
		extends: ["js/recommended"],
		languageOptions: { globals: globals.browser },
	},

	tseslint.configs.strictTypeChecked,
	{
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/prefer-optional-chain": "error",
			"@typescript-eslint/no-confusing-void-expression": [
				"error",
				{ ignoreArrowShorthand: true },
			],
			// Promise-returning interfaces can have synchronous implementations.
			"@typescript-eslint/require-await": "off",
			"@typescript-eslint/no-unnecessary-condition": "off",
			"@typescript-eslint/explicit-module-boundary-types": "off",
			"@typescript-eslint/no-extraneous-class": "off",
		},
	},

	{
		files: ["src/utils/logger.ts"],
		rules: {
			"@typescript-eslint/no-confusing-void-expression": "off",
		},
	},

	{
		files: ["verify/**/*.ts"],
		rules: {
			"@typescript-eslint/no-unsafe-call": "off",
			"@typescript-eslint/no-unsafe-member-access": "off",
		},
	},

	{
		plugins: { unicorn },
		rules: {
			"unicorn/no-for-loop": "error",
			"unicorn/no-array-push-push": "error",
		},
	},

	sonarjs.configs.recommended,
	{
		rules: {
			"sonarjs/cognitive-complexity": ["error", 20],
			"sonarjs/no-duplicate-string": "off",
			"sonarjs/function-return-type": "off",
		},
	},

	{
		plugins: { perfectionist },
		rules: {
			"perfectionist/sort-interfaces": ["error", { type: "natural" }],
			"perfectionist/sort-object-types": ["error", { type: "natural" }],
			"perfectionist/sort-union-types": ["error", { type: "natural" }],
		},
	},

	{
		plugins: { "array-func": arrayFunc.default ?? arrayFunc },
		rules: {
			"array-func/from-map": "error",
			"array-func/no-unnecessary-this-arg": "error",
			"array-func/prefer-flat-map": "error",
			"array-func/prefer-flat": "error",
		},
	},

	{
		plugins: { "@stylistic": stylistic },
		rules: {
			"@stylistic/padding-line-between-statements": [
				"error",
				{ blankLine: "always", prev: "*", next: "return" },
				{ blankLine: "always", prev: "*", next: "throw" },
				{ blankLine: "always", prev: "*", next: "if" },
				{ blankLine: "always", prev: "*", next: "switch" },
				{ blankLine: "always", prev: "*", next: "for" },
				{ blankLine: "always", prev: "*", next: "while" },
				{ blankLine: "always", prev: "*", next: "do" },
				{ blankLine: "always", prev: "*", next: "try" },
				{ blankLine: "always", prev: "*", next: "function" },
				{ blankLine: "always", prev: "*", next: "class" },
				{ blankLine: "always", prev: "block-like", next: "*" },
				{ blankLine: "always", prev: "multiline-const", next: "*" },
				{ blankLine: "always", prev: "multiline-expression", next: "*" },
				{
					blankLine: "always",
					prev: ["const", "let", "var"],
					next: "expression",
				},
				{
					blankLine: "any",
					prev: ["const", "let", "var"],
					next: ["const", "let", "var"],
				},
			],
			"@stylistic/lines-between-class-members": [
				"error",
				"always",
				{ exceptAfterSingleLine: true },
			],
			"@stylistic/spaced-comment": ["error", "always"],
			"@stylistic/jsx-newline": ["error", { prevent: false }],
		},
	},

	{
		name: "activity/react",
		files: ["src/**/*.{ts,tsx}"],
		plugins: { "@eslint-react": eslintReact, "react-hooks": reactHooks },
		rules: {
			// Oxlint owns the common JSX and Hooks rules. Use the upstream compiler
			// for memo dependency analysis; it also checks dependencies inside callbacks.
			"react-hooks/memo-dependencies": "error",
			"react-hooks/config": "error",
			"react-hooks/gating": "error",

			"@eslint-react/no-context-provider": "warn",
			"@eslint-react/no-create-ref": "error",
			"@eslint-react/no-forward-ref": "warn",
			"@eslint-react/no-leaked-conditional-rendering": "error",
			"@eslint-react/no-missing-context-display-name": "warn",
			"@eslint-react/no-misused-capture-owner-stack": "error",
			"@eslint-react/no-nested-lazy-component-declarations": "error",
			"@eslint-react/no-unnecessary-use-prefix": "warn",
			"@eslint-react/no-unused-class-component-members": "warn",
			"@eslint-react/no-unused-props": "warn",
			"@eslint-react/no-unused-state": "warn",
			"@eslint-react/no-use-context": "warn",
			"@eslint-react/use-state": [
				"warn",
				{
					enforceAssignment: false,
					enforceSetterName: false,
					enforceLazyInitialization: true,
				},
			],
			"@eslint-react/jsx-no-leaked-dollar": "warn",
			"@eslint-react/jsx-no-leaked-semicolon": "warn",
			"@eslint-react/dom-no-flush-sync": "error",
			"@eslint-react/dom-no-hydrate": "error",
			"@eslint-react/dom-no-render": "error",
			"@eslint-react/dom-no-use-form-state": "warn",
			"@eslint-react/rsc-function-definition": "error",
			"@eslint-react/web-api-no-leaked-event-listener": "warn",
			"@eslint-react/web-api-no-leaked-fetch": "warn",
			"@eslint-react/web-api-no-leaked-intersection-observer": "warn",
			"@eslint-react/web-api-no-leaked-interval": "warn",
			"@eslint-react/web-api-no-leaked-resize-observer": "warn",
			"@eslint-react/web-api-no-leaked-timeout": "warn",
			"@eslint-react/naming-convention-context-name": "warn",
			"@eslint-react/naming-convention-id-name": "warn",
			"@eslint-react/naming-convention-ref-name": "warn",
		},
	},

	...(await oxlint.buildFromConfigFile("./.oxlintrc.json")),
]);
