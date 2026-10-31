import assert from "node:assert/strict";
import test from "node:test";
import {
  expandGrammar,
  prependContextIncludes,
  validateInternalIncludes,
} from "../../scripts/grammar-tools.mjs";

test("expandGrammar resolves nested variables inside patterns", () => {
  const expanded = expandGrammar({
    scopeName: "source.test",
    variables: {
      word: "[a-z]+",
      wrapped: "(?:${word})",
    },
    patterns: [
      {
        match: "${wrapped}",
        name: "variable.test",
      },
    ],
  });

  assert.equal(expanded.variables, undefined);
  assert.equal(expanded.patterns[0].match, "(?:[a-z]+)");
});

test("expandGrammar rejects unknown variables", () => {
  assert.throws(
    () => expandGrammar({
      variables: {},
      patterns: [{ match: "${missing}" }],
    }),
    /Unknown TextMate variable: missing/,
  );
});

test("expandGrammar rejects cyclic variables", () => {
  assert.throws(
    () => expandGrammar({
      variables: {
        first: "${second}",
        second: "${first}",
      },
      patterns: [{ match: "${first}" }],
    }),
    /Cyclic TextMate variable reference/,
  );
});

test("validateInternalIncludes accepts resolved repository references", () => {
  assert.doesNotThrow(() => validateInternalIncludes({
    patterns: [{ include: "#comment" }],
    repository: {
      comment: { match: "//.*" },
    },
  }));
});

test("validateInternalIncludes rejects missing repository references", () => {
  assert.throws(
    () => validateInternalIncludes({
      patterns: [{ include: "#missing" }],
      repository: {},
    }),
    /Unresolved grammar includes: #missing/,
  );
});

test("prependContextIncludes applies code, literal, and macroString rules", () => {
  const grammar = {
    patterns: [
      { begin: "code", end: "end-code" },
      { begin: "literal", end: "end-literal", contextKind: "literal" },
      { begin: "macro", end: "end-macro", contextKind: "macroString" },
    ],
    repository: {},
  };

  prependContextIncludes(grammar);

  assert.deepEqual(
    grammar.patterns[0].patterns.map((item) => item.include),
    ["#comment", "#compiler-directive", "#git-conflict-marker"],
  );
  assert.deepEqual(grammar.patterns[1].patterns, []);
  assert.deepEqual(
    grammar.patterns[2].patterns.map((item) => item.include),
    ["#compiler-directive"],
  );
  assert.equal(JSON.stringify(grammar).includes("contextKind"), false);
});

test("prependContextIncludes preserves existing child patterns after injected rules", () => {
  const grammar = {
    patterns: [
      {
        begin: "class",
        end: "endclass",
        patterns: [{ include: "#class-item" }],
      },
    ],
    repository: {},
  };

  prependContextIncludes(grammar);

  assert.deepEqual(
    grammar.patterns[0].patterns.map((item) => item.include),
    ["#comment", "#compiler-directive", "#git-conflict-marker", "#class-item"],
  );
});
