package annotations

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestBundled(t *testing.T) {
	b := Bundled()
	if b.AnnotationsVersion < 1 || b.Bytes < 1 || len(b.Keys) == 0 {
		t.Fatalf("annotationsVersion %d, bytes %d, keys %v", b.AnnotationsVersion, b.Bytes, b.Keys)
	}
	for name, source := range map[string]string{
		"annotationApi":    b.API,
		"annotationEditor": b.Editor,
		"acceptAnnotation": b.Accept,
	} {
		if !strings.HasPrefix(source, "function "+name+"(") {
			t.Errorf("%s does not start with function %s(", source[:min(len(source), 40)], name)
		}
	}
	b.Keys[0] = ""
	if Bundled().Keys[0] == "" {
		t.Error("Bundled shares Keys between calls")
	}
}

func TestJSON(t *testing.T) {
	decoder := json.NewDecoder(bytes.NewReader(JSON()))
	decoder.DisallowUnknownFields()
	var b Bundle
	if err := decoder.Decode(&b); err != nil {
		t.Fatal(err)
	}
	if b.API != Bundled().API {
		t.Error("JSON and Bundled disagree")
	}
	JSON()[0] = 0
	if JSON()[0] != '{' {
		t.Error("JSON shares its bytes between calls")
	}
}
