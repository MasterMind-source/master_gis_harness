// Optional Windows docker.exe adapter for a dedicated WSL distribution.
// Install alongside docker.json on a private PATH used only by the GIS launcher.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

type config struct {
	Distribution string
	Drive        string
	OutputMount  string
}

var invalid = errors.New("check docker.json and the GIS drive and DrvFS mounts")

func (c config) arguments(args []string) ([]string, error) {
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`).MatchString(c.Distribution) ||
		!regexp.MustCompile(`^[a-zA-Z]:$`).MatchString(c.Drive) ||
		!regexp.MustCompile(`^/mnt/[a-zA-Z0-9_-]+$`).MatchString(c.OutputMount) {
		return nil, invalid
	}
	out := []string{"--distribution", c.Distribution, "--exec", "docker"}
	const prefix = "--mount=type=bind,src="
	for _, arg := range args {
		if value, ok := strings.CutPrefix(arg, prefix); ok {
			source, dest, found := strings.Cut(value, ",dst=")
			source = strings.ReplaceAll(source, `\`, "/")
			if !found || len(source) < 4 || !strings.EqualFold(source[:2], c.Drive) || source[2] != '/' ||
				strings.ContainsAny(source[3:], ":,\r\n") || path.Clean(source[2:]) != source[2:] {
				return nil, invalid
			}
			var mount string
			switch dest {
			case "/app,readonly", "/input,readonly":
				mount = "/mnt/" + strings.ToLower(c.Drive[:1])
			case "/output", "/output,readonly":
				mount = c.OutputMount
			default:
				return nil, invalid
			}
			arg = prefix + mount + source[2:] + ",dst=" + dest
		}
		out = append(out, arg)
	}
	return out, nil
}

func run() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(exe), "docker.json"))
	if err != nil {
		return err
	}
	var cfg config
	if err = json.Unmarshal(raw, &cfg); err != nil {
		return err
	}
	args, err := cfg.arguments(os.Args[1:])
	if err != nil {
		return err
	}
	cmd := exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "wsl.exe"), args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}

func main() {
	if err := run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
