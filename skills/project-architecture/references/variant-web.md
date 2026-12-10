# Web variant

A repository with `package.json`, `composer.json`, `pyproject.toml`, `go.mod` or `Gemfile` and no firmware build files.

Components are the folders under `clients/`, `services/`, `apps/` or `packages/` that hold their own build file, plus any other first-level folder with one. Each gets an `AGENTS.md`. A single-package repository has no components: the index alone, plus feature docs.

Good feature docs: authentication, payments, a data import, the deploy, an external API the app depends on.
