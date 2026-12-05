import { taijiTestConfig } from "../../../test-guard/factory.ts"

	export default taijiTestConfig({
		test: {
			include: ["src/__tests__/**/*.test.ts"],
			// 全部用例为 mkdtemp 型、已入 fs 池门控：默认档零收集是合法终态，exit 0
			// （增长快照门与校准的零收集判据依赖非零收集包 exit 0）
			passWithNoTests: true,
		},
	build: {
		target: "es2022",
	},
	esbuild: {
		target: "es2022",
	},
});
