import uglify from "@gesslar/uglier"

export default [
  {ignores: ["src/vendor/**"]},
  ...uglify({
    // defaults to src/
    with: ["lints-js", "lints-jsdoc", "node"],
  }),
]
