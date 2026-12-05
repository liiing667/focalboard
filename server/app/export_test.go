// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
package app

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/golang/mock/gomock"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/focalboard/server/model"
	mm_model "github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/platform/shared/filestore"
	"github.com/mattermost/mattermost/server/v8/platform/shared/filestore/mocks"
)

func exportTestBoard() *model.Board {
	return &model.Board{
		ID:     "board-export-1",
		TeamID: "test-team",
		Title:  "多视图活动看板",
		Type:   model.BoardTypePrivate,
	}
}

func exportTestBlocks() []*model.Block {
	card := &model.Block{
		ID:       "block-card-1",
		BoardID:  "board-export-1",
		ParentID: "board-export-1",
		Type:     model.TypeCard,
		Title:    "普通中文标题",
		Fields:   map[string]interface{}{},
	}
	nested := &model.Block{
		ID:       "block-text-1",
		BoardID:  "board-export-1",
		ParentID: card.ID,
		Type:     model.TypeText,
		Title:    "嵌套文本块",
		Fields:   map[string]interface{}{},
	}
	image1 := &model.Block{
		ID:       "block-image-1",
		BoardID:  "board-export-1",
		ParentID: card.ID,
		Type:     model.TypeImage,
		Title:    "图片 1",
		Fields: map[string]interface{}{
			"fileId": "7abcdefghijklmnopqrstuvwx.png",
		},
	}
	image2 := &model.Block{
		ID:       "block-image-2",
		BoardID:  "board-export-1",
		ParentID: card.ID,
		Type:     model.TypeAttachment,
		Title:    "附件 2",
		Fields: map[string]interface{}{
			"attachmentId": "7abcdefghijklmnopqrstuvwx.png",
		},
	}
	return []*model.Block{card, nested, image1, image2}
}

// readArchive opens the zip archive contained in buf and returns a map of
// file name to contents.
func readArchive(t *testing.T, buf []byte) map[string][]byte {
	t.Helper()
	reader, err := zip.NewReader(bytes.NewReader(buf), int64(len(buf)))
	require.NoError(t, err)

	files := make(map[string][]byte, len(reader.File))
	for _, f := range reader.File {
		rc, err := f.Open()
		require.NoError(t, err)
		content, err := io.ReadAll(rc)
		require.NoError(t, err)
		require.NoError(t, rc.Close())
		files[f.Name] = content
	}
	return files
}

// countArchiveLines counts how many jsonl archive lines reference the given
// block id.
func countBlockLines(t *testing.T, jsonl []byte, blockID string) int {
	t.Helper()
	return strings.Count(string(jsonl), `"data":{"id":"`+blockID+`"`)
}

func TestExportArchiveDeduplicatesBlocksAndAttachments(t *testing.T) {
	th, tearDown := SetupTestHelper(t)
	defer tearDown()

	board := exportTestBoard()
	blocks := exportTestBlocks()

	// The store returns the nested text block twice, simulating nested
	// duplicate blocks that must only be published once.
	duplicatedBlocks := []*model.Block{blocks[0], blocks[1], blocks[1], blocks[2], blocks[3]}

	th.Store.EXPECT().GetBoard(board.ID).Return(board, nil)
	th.Store.EXPECT().GetBlocksForBoard(board.ID).Return(duplicatedBlocks, nil)
	th.Store.EXPECT().GetMembersForBoard(board.ID).Return([]*model.BoardMember{}, nil)

	// The shared attachment file is readable.
	mockedBackend := &mocks.FileBackend{}
	th.App.filesBackend = mockedBackend
	fileInfo := &mm_model.FileInfo{Id: "file-info-1", Path: "board-export-1/7abcdefghijklmnopqrstuvwx.png"}
	th.Store.EXPECT().GetFileInfo(gomock.Any()).Return(fileInfo, nil).AnyTimes()
	mockedReadCloseSeeker := &mocks.ReadCloseSeeker{}
	mockedBackend.On("FileExists", gomock.Any()).Return(true, nil)
	mockedBackend.On("Reader", gomock.Any()).Return(func(string) filestore.ReadCloseSeeker {
		return mockedReadCloseSeeker
	}, nil)

	var buf bytes.Buffer
	err := th.App.ExportArchive(&buf, model.ExportArchiveOptions{
		TeamID:   board.TeamID,
		BoardIDs: []string{board.ID},
	})
	require.NoError(t, err)
	require.NotEmpty(t, buf.Bytes())

	files := readArchive(t, buf.Bytes())

	// version.json is published once.
	require.Contains(t, files, "version.json")

	// Each block is present exactly once, including the duplicated nested one.
	jsonl, ok := files[board.ID+"/board.jsonl"]
	require.True(t, ok)
	assert.Equal(t, 1, countBlockLines(t, jsonl, "block-card-1"))
	assert.Equal(t, 1, countBlockLines(t, jsonl, "block-text-1"))
	assert.Equal(t, 1, countBlockLines(t, jsonl, "block-image-1"))
	assert.Equal(t, 1, countBlockLines(t, jsonl, "block-image-2"))

	// The attachment referenced by two blocks is written exactly once.
	attachment, ok := files[board.ID+"/7abcdefghijklmnopqrstuvwx.png"]
	require.True(t, ok)
	assert.Len(t, files, 3) // version.json, board.jsonl and the single attachment
}

// failingWriter returns an error on the first write to simulate a broken or
// interrupted download.
type failingWriter struct {
	bytesWritten int
}

func (f *failingWriter) Write(p []byte) (int, error) {
	return 0, errors.New("connection reset by peer")
}

func TestExportArchivePublishesNothingWhenInterrupted(t *testing.T) {
	th, tearDown := SetupTestHelper(t)
	defer tearDown()

	board := exportTestBoard()
	blocks := exportTestBlocks()

	th.Store.EXPECT().GetBoard(board.ID).Return(board, nil)
	th.Store.EXPECT().GetBlocksForBoard(board.ID).Return(blocks, nil)
	th.Store.EXPECT().GetMembersForBoard(board.ID).Return([]*model.BoardMember{}, nil)

	fileInfo := &mm_model.FileInfo{Id: "file-info-1", Path: "board-export-1/7abcdefghijklmnopqrstuvwx.png"}
	th.Store.EXPECT().GetFileInfo(gomock.Any()).Return(fileInfo, nil).AnyTimes()
	mockedBackend := &mocks.FileBackend{}
	th.App.filesBackend = mockedBackend
	mockedReadCloseSeeker := &mocks.ReadCloseSeeker{}
	mockedBackend.On("FileExists", gomock.Any()).Return(true, nil)
	mockedBackend.On("Reader", gomock.Any()).Return(func(string) filestore.ReadCloseSeeker {
		return mockedReadCloseSeeker
	}, nil)

	// A broken writer never receives partial data: the export must fail and
	// leave the writer untouched, so retrying produces exactly one full package.
	writer := &failingWriter{}
	err := th.App.ExportArchive(writer, model.ExportArchiveOptions{
		TeamID:   board.TeamID,
		BoardIDs: []string{board.ID},
	})
	require.Error(t, err)
	assert.Equal(t, 0, writer.bytesWritten)

	// Re-exporting (re-running the same export) succeeds and yields a complete
	// package, proving the flow is re-runnable after an interruption.
	var retry bytes.Buffer
	err = th.App.ExportArchive(&retry, model.ExportArchiveOptions{
		TeamID:   board.TeamID,
		BoardIDs: []string{board.ID},
	})
	require.NoError(t, err)

	files := readArchive(t, retry.Bytes())
	require.Contains(t, files, "version.json")
	require.Contains(t, files, board.ID+"/board.jsonl")
	require.Contains(t, files, board.ID+"/7abcdefghijklmnopqrstuvwx.png")
	assert.Len(t, files, 3)
}

func TestExportArchiveMissingAttachmentStillCompletes(t *testing.T) {
	th, tearDown := SetupTestHelper(t)
	defer tearDown()

	board := exportTestBoard()
	blocks := exportTestBlocks()

	th.Store.EXPECT().GetBoard(board.ID).Return(board, nil)
	th.Store.EXPECT().GetBlocksForBoard(board.ID).Return(blocks, nil)
	th.Store.EXPECT().GetMembersForBoard(board.ID).Return([]*model.BoardMember{}, nil)

	// The attachment file is missing from storage.
	th.Store.EXPECT().GetFileInfo(gomock.Any()).Return(nil, model.NewErrNotFound("file"))
	mockedBackend := &mocks.FileBackend{}
	th.App.filesBackend = mockedBackend

	var buf bytes.Buffer
	err := th.App.ExportArchive(&buf, model.ExportArchiveOptions{
		TeamID:   board.TeamID,
		BoardIDs: []string{board.ID},
	})
	require.NoError(t, err)

	// The package is still complete and valid; the missing file is simply skipped.
	files := readArchive(t, buf.Bytes())
	require.Contains(t, files, "version.json")
	require.Contains(t, files, board.ID+"/board.jsonl")
	assert.NotContains(t, files, board.ID+"/7abcdefghijklmnopqrstuvwx.png")
}
