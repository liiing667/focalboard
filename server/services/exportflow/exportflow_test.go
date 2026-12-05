// Copyright (c) 2021-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package exportflow

import (
	"archive/zip"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSanitizeAndSlugifyRemovesAllUnsafeCharacters(t *testing.T) {
	tests := []struct {
		name  string
		input string
	}{
		{name: "slashes and question marks", input: "运营/同名活动?看板"},
		{name: "multiple path chars", input: `a/b\c?d?e:f*g<h>i|j"k`},
		{name: "control chars", input: "活动\x00看板\n导出\t?"},
		{name: "windows reserved", input: "CON"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			safe := SanitizeFileName(tt.input)
			slug := SlugifyTitle(tt.input)
			for _, forbidden := range []string{"/", `\`, "?", ":", "*", "<", ">", "|", `"`, "\x00", "\n", "\t"} {
				if strings.Contains(safe, forbidden) {
					t.Fatalf("SanitizeFileName(%q) = %q still contains %q", tt.input, safe, forbidden)
				}
				if strings.Contains(slug, forbidden) {
					t.Fatalf("SlugifyTitle(%q) = %q still contains %q", tt.input, slug, forbidden)
				}
			}
			if safe == "" || slug == "" {
				t.Fatalf("sanitized name is empty: safe=%q slug=%q", safe, slug)
			}
		})
	}

	got := SlugifyTitle("运营/同名活动?看板")
	if got != "运营-同名活动-看板" {
		t.Fatalf("unexpected CJK slug: %q", got)
	}
}

func TestArchiveFileNameStableUniqueForDuplicateTitles(t *testing.T) {
	title := "运营/同名活动?看板"
	firstCopy := ArchiveFileName(title, "b-copy-aaaaaaaa", 1)
	secondCopy := ArchiveFileName(title, "b-copy-bbbbbbbb", 1)
	secondRound := ArchiveFileName(title, "b-copy-aaaaaaaa", 2)

	if firstCopy == secondCopy || firstCopy == secondRound {
		t.Fatalf("allocated names must be unique: %q %q %q", firstCopy, secondCopy, secondRound)
	}
	if again := ArchiveFileName(title, "b-copy-aaaaaaaa", 1); again != firstCopy {
		t.Fatalf("identity allocation is not stable: %q vs %q", again, firstCopy)
	}
	for _, name := range []string{firstCopy, secondCopy, secondRound} {
		if strings.ContainsAny(name, `/\?*:<>|"`) || !strings.HasSuffix(name, ArchiveExtension) {
			t.Fatalf("unsafe archive file name %q", name)
		}
	}
	if !strings.Contains(firstCopy, "b-copy-aaaaaaaa") || !strings.Contains(firstCopy, "round-0001") {
		t.Fatalf("name does not carry copy/round identity: %q", firstCopy)
	}
}

func TestCopyBoardTreeRewritesCopyIdentity(t *testing.T) {
	source := BoardRef{ID: "b-source", Title: "同名活动", TeamID: "team-1"}
	nodes := []TreeNode{
		{ID: "b-source", Type: "board", Title: "同名活动"},
		{ID: "v-view", ParentID: "b-source", RootID: "b-source", Type: "view", Title: "表格"},
		{ID: "c-card", ParentID: "b-source", RootID: "b-source", Type: "card", Title: "报名"},
	}
	copyID := "b-copy-new"
	next := 0
	tree, mapping := CopyBoardTree(source, nodes, copyID, func(old string) string {
		next++
		return "node-" + string(rune('a'+next)) + "-" + old
	})

	if tree.Copy.ID != copyID || tree.Copy.Title != source.Title {
		t.Fatalf("copy identity mismatch: %+v", tree.Copy)
	}
	if mapping["b-source"] != copyID {
		t.Fatalf("source board mapping = %q", mapping["b-source"])
	}
	board := tree.Nodes[0]
	if board.ID != copyID || board.ParentID != "" {
		t.Fatalf("copied board node wrong: %+v", board)
	}
	view := tree.Nodes[1]
	if view.ParentID != copyID || view.RootID != copyID || view.ID == "v-view" {
		t.Fatalf("view relationship was not rewritten: %+v", view)
	}
	card := tree.Nodes[2]
	if card.ParentID != copyID || card.RootID != copyID {
		t.Fatalf("card relationship was not rewritten: %+v", card)
	}
}

func TestContentDispositionUsesUTF8EncodingAndSafeBasename(t *testing.T) {
	fileName := "运营-同名活动-看板__copy-b-copy-a__round-0001.boardarchive"
	header := ContentDisposition(fileName)
	if !strings.HasPrefix(header, `attachment; filename="`) || !strings.Contains(header, `filename*=UTF-8''`) {
		t.Fatalf("unexpected content disposition: %s", header)
	}
	if strings.Contains(header, "运营") {
		t.Fatalf("ASCII fallback should not contain raw CJK: %s", header)
	}
	if !strings.Contains(header, "%E8%BF%90%E8%90%A5") {
		t.Fatalf("UTF-8 filename was not percent-encoded: %s", header)
	}
}

func TestTwoConsecutiveExportRoundsCommitSharedIdentity(t *testing.T) {
	root := t.TempDir()
	registry, err := NewRegistry(filepath.Join(root, "registry"))
	if err != nil {
		t.Fatal(err)
	}

	title := "运营/同名活动?看板"
	copyID := "b-copy-round-check"
	source := BoardRef{ID: "b-source", Title: title}
	nodes := []TreeNode{
		{ID: source.ID, Type: "board", Title: title},
		{ID: "c-1", ParentID: source.ID, RootID: source.ID, Type: "card", Title: "活动卡片"},
	}
	tree, _ := CopyBoardTree(source, nodes, copyID, func(old string) string { return copyID + "-" + old })
	fixedNow := time.Date(2026, 12, 6, 1, 2, 3, 0, time.UTC)

	var results []*Result
	for round := 1; round <= 2; round++ {
		result, runErr := registry.Run(Request{
			Title:         title,
			SourceBoardID: source.ID,
			CopyID:        copyID,
			Tree:          tree,
			Now:           func() time.Time { return fixedNow.Add(time.Duration(round) * time.Minute) },
		})
		if runErr != nil {
			t.Fatalf("round %d failed: %v", round, runErr)
		}
		results = append(results, result)
	}

	list, err := registry.ListDownloads()
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Downloads) != 2 {
		t.Fatalf("download list has %d records, want 2", len(list.Downloads))
	}

	names := map[string]bool{}
	for i, result := range results {
		record := list.Downloads[i]
		if record.FileName != result.Manifest.FileName || record.ManifestName != result.Manifest.ManifestName {
			t.Fatalf("list/manifest identity mismatch for round %d", i+1)
		}
		if record.CopyID != copyID || record.Round != i+1 {
			t.Fatalf("record identity wrong: %+v", record)
		}
		if names[record.FileName] {
			t.Fatalf("duplicate download name %q", record.FileName)
		}
		names[record.FileName] = true

		digest, size, err := HashFileSHA256(result.PackagePath)
		if err != nil {
			t.Fatal(err)
		}
		if digest != record.PackageSHA256 || size != record.PackageSize {
			t.Fatalf("package checksum mismatch for %s", record.FileName)
		}
		sidecar, err := registry.GetManifest(record.FileName)
		if err != nil {
			t.Fatal(err)
		}
		if sidecar.PackageSHA256 != digest || sidecar.ExportID != record.ExportID {
			t.Fatalf("sidecar manifest does not match committed record")
		}
		assertArchiveContainsIdentity(t, result.PackagePath, copyID, record.ExportID, record.FileName)
	}

	entries, err := os.ReadDir(filepath.Join(registry.Root(), "staging"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("staging was not cleaned: %v", entries)
	}
}

func TestFailedPackageGenerationRollsBack(t *testing.T) {
	root := t.TempDir()
	registry, err := NewRegistry(filepath.Join(root, "registry"))
	if err != nil {
		t.Fatal(err)
	}
	wantErr := "simulated archive failure"
	_, runErr := registry.Run(Request{
		Title:  "坏/名称?",
		CopyID: "b-copy-fail",
		Tree: BoardTree{
			Copy:  BoardRef{ID: "b-copy-fail", Title: "坏/名称?"},
			Nodes: []TreeNode{{ID: "b-copy-fail", Type: "board", Title: "坏/名称?"}},
		},
		PackageWriter: func(io.Writer, Manifest) error { return os.ErrInvalid },
	})
	if runErr == nil || !strings.Contains(runErr.Error(), "generate package") {
		t.Fatalf("expected wrapped package error, got %v", runErr)
	}

	list, err := registry.ListDownloads()
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Downloads) != 0 {
		t.Fatalf("failed flow committed %d downloads", len(list.Downloads))
	}
	downloads, _ := os.ReadDir(filepath.Join(registry.Root(), "downloads"))
	if len(downloads) != 0 {
		t.Fatalf("published downloads remain after rollback: %v", downloads)
	}
	manifests, _ := os.ReadDir(filepath.Join(registry.Root(), "manifests"))
	if len(manifests) != 0 {
		t.Fatalf("published manifests remain after rollback: %v", manifests)
	}
	rollbacks, err := os.ReadDir(filepath.Join(registry.Root(), "rollbacks"))
	if err != nil || len(rollbacks) != 1 {
		t.Fatalf("expected one rollback record, got %d err=%v", len(rollbacks), err)
	}
	rbBytes, err := os.ReadFile(filepath.Join(registry.Root(), "rollbacks", rollbacks[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	var rollback RollbackRecord
	if err := json.Unmarshal(rbBytes, &rollback); err != nil {
		t.Fatal(err)
	}
	if rollback.Status != "rolled_back" || !strings.Contains(rollback.Reason, "package generation failed") {
		t.Fatalf("unexpected rollback record: %+v", rollback)
	}
	_ = wantErr
}

func assertArchiveContainsIdentity(t *testing.T, packagePath, copyID, exportID, fileName string) {
	t.Helper()
	reader, err := zip.OpenReader(packagePath)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	var manifest Manifest
	var boardJSONL string
	for _, file := range reader.File {
		switch file.Name {
		case "export-manifest.json":
			rc, err := file.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer rc.Close()
			if err := json.NewDecoder(rc).Decode(&manifest); err != nil {
				t.Fatal(err)
			}
		case copyID + "/board.jsonl":
			rc, err := file.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer rc.Close()
			buf := make([]byte, file.UncompressedSize64)
			if _, err := io.ReadFull(rc, buf); err != nil {
				t.Fatal(err)
			}
			boardJSONL = string(buf)
		}
	}
	if manifest.ExportID != exportID || manifest.CopyID != copyID || manifest.FileName != fileName {
		t.Fatalf("archive manifest identity mismatch: %+v", manifest)
	}
	if !strings.Contains(boardJSONL, `"type":"board"`) || !strings.Contains(boardJSONL, copyID) {
		t.Fatalf("board tree missing copied identity: %s", boardJSONL)
	}
}
