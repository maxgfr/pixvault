// semantic-release: version from Conventional Commits and a GitHub release
// with notes. No commit is pushed back: the version lives in the tag. The
// release workflow reads published/version to build the CLI binaries.
module.exports = {
  branches: ["main"],
  plugins: [
    ["@semantic-release/commit-analyzer", { preset: "conventionalcommits" }],
    ["@semantic-release/release-notes-generator", { preset: "conventionalcommits" }],
    ["@semantic-release/exec", { successCmd: 'echo "published=true" >> "$GITHUB_OUTPUT" && echo "version=${nextRelease.version}" >> "$GITHUB_OUTPUT"' }],
    // A failed release shows in the Actions run; no tracking issue needed.
    // The release stays a draft until the release workflow has attached every file.
    ["@semantic-release/github", { draftRelease: true, failComment: false, failTitle: false, successComment: false }],
  ],
};
