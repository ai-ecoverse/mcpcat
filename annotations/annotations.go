package annotations

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"slices"
	"sync"
)

//go:embed annotations.json
var raw []byte

type Bundle struct {
	AnnotationsVersion int      `json:"annotationsVersion"`
	Bytes              int      `json:"bytes"`
	Keys               []string `json:"keys"`
	API                string   `json:"api"`
	Editor             string   `json:"editor"`
	Accept             string   `json:"accept"`
}

var parsed = sync.OnceValue(func() Bundle {
	var b Bundle
	if err := json.Unmarshal(raw, &b); err != nil {
		panic("annotations: annotations.json: " + err.Error())
	}
	return b
})

func Bundled() Bundle {
	b := parsed()
	b.Keys = slices.Clone(b.Keys)
	return b
}

func JSON() []byte { return bytes.Clone(raw) }
