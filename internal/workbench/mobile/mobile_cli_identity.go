package mobile

// mobileIdentityCommand wraps a launch prefix with the Python guest identity helper
// supplied through EmbeddedAssets. Runs after the guest login shell initializes PATH/env.
func (s *Service) mobileIdentityCommand(prefix, args []string) []string {
	script := s.deps.Assets.MobileCLIIdentityPy
	if len(prefix) == 5 && prefix[0] == "env" && prefix[2] == "/usr/local/bin/ws-cli-account" && prefix[3] == "run" {
		command := []string{prefix[0], prefix[1], "python3", "-I", "-c", script, "official", prefix[2], prefix[4]}
		return append(command, args...)
	}
	if len(prefix) == 1 && prefix[0] == "claude" || len(prefix) == 2 && prefix[0] == "ccs" {
		command := []string{"python3", "-I", "-c", script, prefix[0]}
		if prefix[0] == "ccs" {
			command = append(command, prefix[1])
		}
		return append(command, args...)
	}
	return append(append([]string(nil), prefix...), args...)
}
