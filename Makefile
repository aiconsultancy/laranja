.DEFAULT_GOAL := help
tasks := deps typecheck typecheck-tsc lint format check hooks-install hooks workflow-check
.PHONY: help $(tasks)
help:
	@echo "make <target>  $(tasks)"
$(tasks):
	@mise run $@
