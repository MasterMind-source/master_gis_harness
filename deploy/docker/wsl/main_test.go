package main

import (
	"slices"
	"testing"
)

func TestDockerMounts(t *testing.T) {
	cfg := config{"GIS-Local", "D:", "/mnt/gis-data"}
	const bind = `--mount=type=bind,src=d:\GIS data\task\`
	for _, qc := range []string{"", ",readonly"} {
		got, err := cfg.arguments([]string{"create", "--network=none", bind + "app,dst=/app,readonly", bind + "input,dst=/input,readonly", bind + "output,dst=/output" + qc})
		want := []string{"--distribution", "GIS-Local", "--exec", "docker", "create", "--network=none",
			"--mount=type=bind,src=/mnt/d/GIS data/task/app,dst=/app,readonly",
			"--mount=type=bind,src=/mnt/d/GIS data/task/input,dst=/input,readonly",
			"--mount=type=bind,src=/mnt/gis-data/GIS data/task/output,dst=/output" + qc}
		if err != nil || !slices.Equal(got, want) {
			t.Fatal(got, err)
		}
	}
	for _, arg := range []string{bind + "app,dst=/app", bind + "../other,dst=/output", `--mount=type=bind,src=C:\task,dst=/output`} {
		if _, err := cfg.arguments([]string{"create", arg}); err == nil {
			t.Fatal(arg)
		}
	}
	cfg.Distribution = "--help"
	if _, err := cfg.arguments([]string{"ps"}); err == nil {
		t.Fatal("invalid distribution")
	}
}
