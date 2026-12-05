// Copyright (c) 2021-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Command exportflowcheck exercises the rollbackable copy/export flow with
// real ZIP packages, a download list, sidecar manifests and a copied tree.
package main

import (
	"archive/zip"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mattermost/focalboard/server/services/exportflow"
)

type checkResult struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

type roundReport struct {
	Round         int                 `json:"round"`
	ExportID      string              `json:"exportId"`
	CopyID        string              `json:"copyId"`
	FileName      string              `json:"fileName"`
	ManifestName  string              `json:"manifestName"`
	PackagePath   string              `json:"packagePath"`
	ManifestPath  string              `json:"manifestPath"`
	PackageSHA256 string              `json:"packageSha256"`
	Checks        []checkResult       `json:"checks"`
	Manifest      exportflow.Manifest `json:"manifest"`
}

type report struct {
	OK               bool          `json:"ok"`
	GeneratedAt      time.Time     `json:"generatedAt"`
	EvidenceRoot     string        `json:"evidenceRoot"`
	RegistryRoot     string        `json:"registryRoot"`
	DownloadListPath string        `json:"downloadListPath"`
	CopiedTreePath   string        `json:"copiedTreePath"`
	Title            string        `json:"title"`
	CopyID           string        `json:"copyId"`
	Rounds           []roundReport `json:"rounds"`
	Checks           []checkResult `json:"checks"`
}

func main() {
	root := flag.String("root", "", "evidence workspace root")
	reportPath := flag.String("report", "", "JSON report output path")
	flag.Parse()
	if strings.TrimSpace(*root) == "" || strings.TrimSpace(*reportPath) == "" {
		fmt.Fprintln(os.Stderr, "usage: exportflowcheck --root <dir> --report <file.json>")
		os.Exit(2)
	}

	rep, err := run(*root)
	if err != nil {
		fmt.Fprintf(os.Stderr, "EXPORT_FLOW_CHECK_FAILED: %v\n", err)
		if rep != nil {
			_ = writeReport(*reportPath, rep)
		}
		os.Exit(1)
	}
	if err := writeReport(*reportPath, rep); err != nil {
		fmt.Fprintf(os.Stderr, "write report: %v\n", err)
		os.Exit(1)
	}
	for _, check := range rep.Checks {
		status := "PASS"
		if !check.OK {
			status = "FAIL"
		}
		fmt.Printf("%s %s %s\n", status, check.Name, check.Detail)
	}
	for _, round := range rep.Rounds {
		fmt.Printf("ROUND %d %s %s\n", round.Round, round.FileName, round.PackageSHA256[:12])
	}
	if !rep.OK {
		os.Exit(1)
	}
	fmt.Println("EXPORT_FLOW_E2E_PASSED")
}

func run(root string) (*report, error) {
	if err := os.MkdirAll(root, 0o755); err != nil {
		return nil, err
	}
	registryRoot := filepath.Join(root, "export-registry")
	copiedTreeRoot := filepath.Join(root, "copied-board-tree")
	registry, err := exportflow.NewRegistry(registryRoot)
	if err != nil {
		return nil, err
	}

	title := "运营/同名活动?看板"
	source := exportflow.BoardRef{ID: "b-src-same-title-0001", Title: title, TeamID: "team-ops"}
	nodes := []exportflow.TreeNode{
		{ID: source.ID, Type: "board", Title: title},
		{ID: "v-active-view", ParentID: source.ID, RootID: source.ID, Type: "view", Title: "活动看板视图"},
		{ID: "c-registration", ParentID: source.ID, RootID: source.ID, Type: "card", Title: "活动/报名?确认"},
		{ID: "a-banner", ParentID: "c-registration", RootID: source.ID, Type: "attachment", Title: "banner?.png"},
	}
	copyID := "b-copy-stable-a1b2c3d4"
	nodeCounter := 0
	tree, _ := exportflow.CopyBoardTree(source, nodes, copyID, func(oldID string) string {
		nodeCounter++
		return fmt.Sprintf("%s-node-%03d-%s", copyID, nodeCounter, oldID)
	})

	treePath := filepath.Join(copiedTreeRoot, copyID)
	if err := os.MkdirAll(treePath, 0o755); err != nil {
		return nil, err
	}
	treeBytes, _ := json.MarshalIndent(tree, "", "  ")
	if err := os.WriteFile(filepath.Join(treePath, "tree.json"), treeBytes, 0o644); err != nil {
		return nil, err
	}
	var jsonl strings.Builder
	for _, node := range tree.Nodes {
		line, _ := json.Marshal(struct {
			Type string              `json:"type"`
			Data exportflow.TreeNode `json:"data"`
		}{Type: node.Type, Data: node})
		jsonl.Write(line)
		jsonl.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(treePath, "board.jsonl"), []byte(jsonl.String()), 0o644); err != nil {
		return nil, err
	}

	rep := &report{
		GeneratedAt:      time.Now().UTC(),
		EvidenceRoot:     root,
		RegistryRoot:     registryRoot,
		DownloadListPath: filepath.Join(registryRoot, "download-list.json"),
		CopiedTreePath:   treePath,
		Title:            title,
		CopyID:           copyID,
		Checks:           []checkResult{},
	}

	occupiedNames := map[string]bool{}
	for round := 1; round <= 2; round++ {
		result, err := registry.Run(exportflow.Request{
			Title:         title,
			SourceBoardID: source.ID,
			CopyID:        copyID,
			TeamID:        source.TeamID,
			Round:         round,
			Tree:          tree,
			Now:           func() time.Time { return time.Date(2026, 12, 6, 1, round, 0, 0, time.UTC) },
		})
		if err != nil {
			rep.OK = false
			rep.Checks = append(rep.Checks, checkResult{Name: fmt.Sprintf("round-%d-run", round), OK: false, Detail: err.Error()})
			return rep, err
		}
		rr := roundReport{
			Round:         round,
			ExportID:      result.Manifest.ExportID,
			CopyID:        result.Manifest.CopyID,
			FileName:      result.Manifest.FileName,
			ManifestName:  result.Manifest.ManifestName,
			PackagePath:   result.PackagePath,
			ManifestPath:  result.ManifestPath,
			PackageSHA256: result.Manifest.PackageSHA256,
			Manifest:      result.Manifest,
			Checks:        []checkResult{},
		}

		safeName := !strings.ContainsAny(result.Manifest.FileName, `/\?*:<>|"`)
		rr.Checks = append(rr.Checks, checkResult{Name: "safe-basename", OK: safeName, Detail: result.Manifest.FileName})
		if !safeName {
			rep.OK = false
		}
		if occupiedNames[result.Manifest.FileName] {
			rr.Checks = append(rr.Checks, checkResult{Name: "unique-filename", OK: false, Detail: "duplicate"})
			rep.OK = false
		} else {
			occupiedNames[result.Manifest.FileName] = true
			rr.Checks = append(rr.Checks, checkResult{Name: "unique-filename", OK: true, Detail: result.Manifest.FileName})
		}

		digest, size, err := exportflow.HashFileSHA256(result.PackagePath)
		hashOK := err == nil && digest == result.Manifest.PackageSHA256 && size == result.Manifest.PackageSize
		rr.Checks = append(rr.Checks, checkResult{Name: "package-checksum", OK: hashOK, Detail: digest})
		if !hashOK {
			rep.OK = false
		}

		sidecar, err := registry.GetManifest(result.Manifest.FileName)
		manifestOK := err == nil && sidecar.ExportID == result.Manifest.ExportID && sidecar.FileName == result.Manifest.FileName && sidecar.CopyID == copyID
		rr.Checks = append(rr.Checks, checkResult{Name: "sidecar-manifest-identity", OK: manifestOK, Detail: result.ManifestPath})
		if !manifestOK {
			rep.OK = false
		}

		archiveCheck, archiveDetail := inspectArchive(result.PackagePath, copyID, result.Manifest.ExportID, result.Manifest.FileName, treePath)
		rr.Checks = append(rr.Checks, checkResult{Name: "archive-tree-and-manifest", OK: archiveCheck, Detail: archiveDetail})
		if !archiveCheck {
			rep.OK = false
		}
		rep.Rounds = append(rep.Rounds, rr)
	}

	list, err := registry.ListDownloads()
	if err != nil {
		return rep, err
	}
	listOK := len(list.Downloads) == 2
	rep.Checks = append(rep.Checks, checkResult{Name: "download-list-two-rounds", OK: listOK, Detail: fmt.Sprintf("records=%d", len(list.Downloads))})
	if !listOK {
		rep.OK = false
	}
	listIdentityOK := true
	for i, record := range list.Downloads {
		if record.Round != i+1 || record.CopyID != copyID || record.FileName != rep.Rounds[i].FileName {
			listIdentityOK = false
			rep.Checks = append(rep.Checks, checkResult{Name: "download-list-identity-order", OK: false, Detail: record.FileName})
		}
	}
	rep.OK = listOK && listIdentityOK && allChecksOK(rep.Rounds)
	rep.Checks = append(rep.Checks, checkResult{
		Name:   "two-consecutive-export-rounds",
		OK:     rep.OK,
		Detail: "two committed packages, manifests and list records",
	})
	return rep, nil
}

func allChecksOK(rounds []roundReport) bool {
	for _, round := range rounds {
		for _, check := range round.Checks {
			if !check.OK {
				return false
			}
		}
	}
	return true
}

func inspectArchive(packagePath, copyID, exportID, fileName, treePath string) (bool, string) {
	reader, err := zip.OpenReader(packagePath)
	if err != nil {
		return false, err.Error()
	}
	defer reader.Close()

	var embedded exportflow.Manifest
	var archiveJSONL string
	for _, file := range reader.File {
		switch file.Name {
		case "export-manifest.json":
			rc, err := file.Open()
			if err != nil {
				return false, err.Error()
			}
			decoder := json.NewDecoder(rc)
			if err := decoder.Decode(&embedded); err != nil {
				_ = rc.Close()
				return false, err.Error()
			}
			_ = rc.Close()
		case copyID + "/board.jsonl":
			rc, err := file.Open()
			if err != nil {
				return false, err.Error()
			}
			buf := make([]byte, file.UncompressedSize64)
			if _, err := io.ReadFull(rc, buf); err != nil {
				_ = rc.Close()
				return false, err.Error()
			}
			_ = rc.Close()
			archiveJSONL = string(buf)
		}
	}
	if embedded.ExportID != exportID || embedded.CopyID != copyID || embedded.FileName != fileName {
		return false, fmt.Sprintf("embedded manifest mismatch: %+v", embedded)
	}
	if !strings.Contains(archiveJSONL, `"type":"board"`) || !strings.Contains(archiveJSONL, copyID) {
		return false, "archive board jsonl missing copied board"
	}
	treeJSONL, err := os.ReadFile(filepath.Join(treePath, "board.jsonl"))
	if err != nil {
		return false, err.Error()
	}
	if string(treeJSONL) != archiveJSONL {
		return false, "materialized copied tree differs from archive board.jsonl"
	}
	return true, "manifest, archive tree and copied-board tree match"
}
func writeReport(path string, rep *report) error {
	if rep == nil {
		return fmt.Errorf("nil report")
	}
	b, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return os.WriteFile(path, b, 0o644)
}
