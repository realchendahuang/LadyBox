package guestprofile

import (
	"errors"
	"regexp"
	"strings"
)

var homePattern = regexp.MustCompile(`^/home/[A-Za-z][A-Za-z0-9_.-]{0,62}$`)

func validateHardwareOptions(o Options) error {
	for _, home := range []string{o.WorkHome, o.BrowserHome} {
		if home != "" && !homePattern.MatchString(home) {
			return errors.New("主目录须为 /home/ 下独立的单层目录，仅含字母、数字、点、连字符或下划线")
		}
		if home == "/home/cage" || home == "/home/cage-browser" || home == "/home/devuser" || home == "/home/webuser" {
			return errors.New("主目录不能使用基础镜像的保留账户目录")
		}
	}
	if o.WorkHome != "" && o.WorkHome == o.BrowserHome {
		return errors.New("两个账户不能共用主目录")
	}
	switch o.GraphicsBackend {
	case "", "auto", "vulkan", "opengl", "software":
	default:
		return errors.New("图形渲染后端无效")
	}
	switch o.GPUBackend {
	case "", "default":
	default:
		return errors.New("虚拟 GPU 后端无效")
	}
	if o.WebGL == "disabled" && o.GraphicsBackend != "" && o.GraphicsBackend != "auto" {
		return errors.New("关闭 WebGL 时不能要求指定 3D 渲染后端")
	}
	if o.AudioModel != "" {
		m, ok := findAudioModel(o.AudioModel)
		if !ok {
			return errors.New("音频型号不存在")
		}
		if o.AudioDescription != "" && o.AudioDescription != m.Label {
			return errors.New("音频描述须与已选型号一致")
		}
		if o.AudioName != "" && !strings.HasPrefix(o.AudioName, "alsa_output.usb-"+m.Stem+"_") {
			return errors.New("音频设备名与已选型号不一致")
		}
	}
	return nil
}

func (p *Profile) WorkHomePath() string {
	if p == nil {
		return "/home/devuser"
	}
	if p.WorkHome != "" {
		return p.WorkHome
	}
	return "/home/" + p.Username
}
func (p *Profile) BrowserHomePath() string {
	if p == nil {
		return "/home/webuser"
	}
	if p.BrowserHome != "" {
		return p.BrowserHome
	}
	return "/home/" + p.BrowserUsername
}

// Platform refers to the guest OS (Linux ARM64). No renderer names are spoofed.
func (o Options) ValidatePlatform(platform string) error {
	if platform != "" && platform != "linux" {
		return errors.New("当前仅支持 Linux 客机")
	}
	return o.Validate()
}

func (p *Profile) GraphicsFlags() []string {
	if p == nil {
		return nil
	}
	switch p.GraphicsBackend {
	case "vulkan":
		return []string{"--use-gl=angle", "--use-angle=vulkan", "--enable-zero-copy"}
	case "opengl":
		return []string{"--use-gl=angle", "--use-angle=gl", "--enable-zero-copy"}
	case "software":
		return []string{"--use-gl=angle", "--use-angle=swiftshader"}
	}
	return nil
}
