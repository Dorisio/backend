.PHONY: help install setup up down logs migrate migrate-dry-run migrate-rollback seed generate dev build test lint type-check format format-check studio verify-backup clean

COMPOSE ?= docker compose

help:
	@awk 'BEGIN {FS = ":.*##"} /^[a-zA-Z_-]+:.*##/ {printf "%-14s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

install: ## Install the pinned dependencies
	pnpm install --frozen-lockfile

setup: ## Create local config, start services, migrate, and seed the database
	@test -f env/.env.local || cp env/.env.example env/.env.local
	$(MAKE) up
	$(MAKE) migrate
	$(MAKE) seed

up: ## Start PostgreSQL, Redis, and the development container
	$(COMPOSE) up -d

down: ## Stop local services and remove containers
	$(COMPOSE) down

logs: ## Follow development container logs
	$(COMPOSE) logs -f backend

migrate: ## Apply pending migrations behind the safety gates
	pnpm db:migrate

migrate-dry-run: ## Preview pending migrations and safety findings without applying
	pnpm db:migrate:dry-run

migrate-rollback: ## Roll back the most recent applied migration
	pnpm db:rollback

verify-backup: ## Deep-verify backup artifacts (digest, freshness) and record history
	pnpm verify-backup

seed: ## Seed idempotent roles and permissions
	pnpm db:seed

generate: ## Generate the Prisma client
	pnpm prisma:generate

dev: ## Start the API with the local toolchain
	pnpm dev

build: ## Compile TypeScript
	pnpm build

test: ## Run the test suite once
	pnpm test:run

lint: ## Run ESLint
	pnpm lint

type-check: ## Check TypeScript without emitting files
	pnpm type-check

format: ## Format source files
	pnpm format

format-check: ## Verify formatting without changing files
	pnpm exec prettier --check "src/**/*.{ts,tsx}"

studio: ## Open Prisma Studio
	pnpm prisma:studio

diagnose: ## Run automated initial incident diagnostics
	pnpm diagnostics

clean: ## Remove generated build output
	rm -rf dist
