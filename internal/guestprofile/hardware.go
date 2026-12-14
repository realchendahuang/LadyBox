package guestprofile

import (
	_ "embed"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
)

// Public product names, not device serial numbers or claims of USB passthrough.
//
//go:embed audio-models.json
var audioModelsJSON []byte

type AudioModel struct {
	ID     string `json:"id"`
	Vendor string `json:"vendor"`
	Model  string `json:"model"`
	Label  string `json:"label"`
	Stem   string `json:"stem"`
	Source string `json:"source"`
}

var loadAudioModels = sync.OnceValue(func() []AudioModel {
	var models []AudioModel
	if json.Unmarshal(audioModelsJSON, &models) != nil {
		return nil
	}
	return models
})

// AudioModels returns a copy of the embedded audio model catalog so callers
// cannot mutate shared state while avoiding repeated JSON unmarshaling.
func AudioModels() []AudioModel {
	models := loadAudioModels()
	if len(models) == 0 {
		return nil
	}
	return slices.Clone(models)
}

func findAudioModel(id string) (AudioModel, bool) {
	for _, m := range loadAudioModels() {
		if m.ID == id {
			return m, true
		}
	}
	return AudioModel{}, false
}

func chooseAudio(o *Options) error {
	models := loadAudioModels()
	if len(models) == 0 {
		return errors.New("音频型号库不可用")
	}
	index, err := choose(len(models))
	if err != nil {
		return err
	}
	model := models[index]
	if o.AudioModel != "" {
		var ok bool
		model, ok = findAudioModel(o.AudioModel)
		if !ok {
			return errors.New("音频型号不存在")
		}
	}
	auto := o.AudioName == "" && o.AudioDescription == ""
	if o.AudioName == "" {
		id, err := randomText(8)
		if err != nil {
			return err
		}
		o.AudioName = "alsa_output.usb-" + model.Stem + "_" + strings.ToUpper(id) + "-00.analog-stereo"
	}
	if o.AudioDescription == "" {
		o.AudioDescription = model.Label
	}
	if auto {
		o.AudioModel = model.ID
	}
	return nil
}

func naturalUsername() (string, error) {
	firstNames := []string{
		"alex", "sam", "jordan", "taylor", "casey", "jamie", "morgan", "robin",
		"riley", "devon", "logan", "cameron", "avery", "parker", "quinn", "hayden",
		"blake", "reese", "elliot", "rowan", "noah", "liam", "emma", "olivia",
		"lucas", "ethan", "mason", "sophia", "claire", "daniel", "nathan", "ryan",
		"kevin", "jason", "eric", "adam", "justin", "brandon", "tyler", "rachel",
		"hannah", "lauren", "sarah", "emily", "chloe", "grace", "maya", "leo",
		"owen", "caleb", "isaac", "evan", "cole", "ian", "sean", "elena",
		"nina", "vera", "milan", "felix", "oscar", "hugo", "theo", "arthur",
	}
	surnames := []string{
		"chen", "wang", "lin", "miller", "clark", "hall", "walker", "young",
		"allen", "king", "wright", "scott", "green", "baker", "adams", "nelson",
		"carter", "park", "kim", "patel", "ross", "bell", "ward", "reed",
	}
	i, err := choose(len(firstNames))
	if err != nil {
		return "", err
	}
	style, err := choose(3)
	if err != nil {
		return "", err
	}
	j, err := choose(len(surnames))
	if err != nil {
		return "", err
	}
	n, err := choose(900)
	if err != nil {
		return "", err
	}
	switch style {
	case 0:
		return firstNames[i] + "_" + surnames[j], nil
	case 1:
		return firstNames[i] + surnames[j][:1] + string(rune('1'+n%9)) + string(rune('0'+(n/9)%10)), nil
	default:
		return firstNames[i] + "_" + surnames[j][:1] + string(rune('0'+(n/90)%10)) + string(rune('0'+n%10)), nil
	}
}
