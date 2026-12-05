package integrationtests

import (
	"archive/zip"
	"bytes"
	"io"
	"strings"
	"testing"

	"github.com/mattermost/focalboard/server/model"
	"github.com/mattermost/focalboard/server/utils"
	"github.com/stretchr/testify/require"
)

func TestExportBoard(t *testing.T) {
	t.Run("export single board", func(t *testing.T) {
		th := SetupTestHelper(t).InitBasic()
		defer th.TearDown()

		board := &model.Board{
			ID:        utils.NewID(utils.IDTypeBoard),
			TeamID:    "test-team",
			Title:     "Export Test Board",
			CreatedBy: th.GetUser1().ID,
			Type:      model.BoardTypeOpen,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
		}

		block := &model.Block{
			ID:        utils.NewID(utils.IDTypeCard),
			ParentID:  board.ID,
			Type:      model.TypeCard,
			BoardID:   board.ID,
			Title:     "Test card # for export",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
		}

		babs := &model.BoardsAndBlocks{
			Boards: []*model.Board{board},
			Blocks: []*model.Block{block},
		}

		babs, resp := th.Client.CreateBoardsAndBlocks(babs)
		th.CheckOK(resp)

		// export the board to an in-memory archive file
		buf, resp := th.Client.ExportBoardArchive(babs.Boards[0].ID)
		th.CheckOK(resp)
		require.NotNil(t, buf)

		// import the archive file to team 0
		resp = th.Client.ImportArchive(model.GlobalTeamID, bytes.NewReader(buf))
		th.CheckOK(resp)
		require.NoError(t, resp.Error)

		// check for test card
		boardsImported, err := th.Server.App().GetBoardsForUserAndTeam(th.GetUser1().ID, model.GlobalTeamID, true)
		require.NoError(t, err)
		require.Len(t, boardsImported, 1)
		boardImported := boardsImported[0]
		blocksImported, err := th.Server.App().GetBlocksForBoard(boardImported.ID)
		require.NoError(t, err)
		require.Len(t, blocksImported, 1)
		require.Equal(t, block.Title, blocksImported[0].Title)
	})

	t.Run("export then re-import keeps every block and attachment once, titles verbatim", func(t *testing.T) {
		th := SetupTestHelper(t).InitBasic()
		defer th.TearDown()

		board := &model.Board{
			ID:        utils.NewID(utils.IDTypeBoard),
			TeamID:    "test-team",
			Title:     "多视图活动看板",
			CreatedBy: th.GetUser1().ID,
			Type:      model.BoardTypeOpen,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
		}

		// A plain Chinese card, plus cards whose titles start with '=' and '+'
		// and must be handed to spreadsheets verbatim.
		card := &model.Block{
			ID:        utils.NewID(utils.IDTypeCard),
			ParentID:  board.ID,
			Type:      model.TypeCard,
			BoardID:   board.ID,
			Title:     "普通中文标题",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
			Fields:    map[string]interface{}{},
		}
		equalCard := &model.Block{
			ID:        utils.NewID(utils.IDTypeCard),
			ParentID:  board.ID,
			Type:      model.TypeCard,
			BoardID:   board.ID,
			Title:     "=1+2",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
			Fields:    map[string]interface{}{},
		}
		plusCard := &model.Block{
			ID:        utils.NewID(utils.IDTypeCard),
			ParentID:  board.ID,
			Type:      model.TypeCard,
			BoardID:   board.ID,
			Title:     "+1 活动预算",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
			Fields:    map[string]interface{}{},
		}

		// Two attachment blocks referencing the same uploaded file.
		// First create the board and the three cards (the board must exist
		// before a file can be uploaded to it).
		babs := &model.BoardsAndBlocks{
			Boards: []*model.Board{board},
			Blocks: []*model.Block{card, equalCard, plusCard},
		}
		babs, resp := th.Client.CreateBoardsAndBlocks(babs)
		th.CheckOK(resp)

		createdBoard := babs.Boards[0]
		var createdCard *model.Block
		for _, b := range babs.Blocks {
			if b.Title == "普通中文标题" {
				createdCard = b
			}
		}
		require.NotNil(t, createdCard)

		// Upload one file, then create an image and an attachment block that
		// both reference the same file id.
		upload, resp := th.Client.TeamUploadFile("test-team", createdBoard.ID, bytes.NewBufferString("attachment-bytes"))
		th.CheckOK(resp)
		require.NotNil(t, upload)

		imageBlock := &model.Block{
			ID:        utils.NewID(utils.IDTypeBlock),
			ParentID:  createdCard.ID,
			Type:      model.TypeImage,
			BoardID:   createdBoard.ID,
			Title:     "图片",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
			Fields:    map[string]interface{}{"fileId": upload.FileID},
		}
		attachmentBlock := &model.Block{
			ID:        utils.NewID(utils.IDTypeBlock),
			ParentID:  createdCard.ID,
			Type:      model.TypeAttachment,
			BoardID:   createdBoard.ID,
			Title:     "附件",
			CreatedBy: th.GetUser1().ID,
			CreateAt:  utils.GetMillis(),
			UpdateAt:  utils.GetMillis(),
			Fields:    map[string]interface{}{"attachmentId": upload.FileID},
		}
		inserted, resp := th.Client.InsertBlocks(createdBoard.ID, []*model.Block{imageBlock, attachmentBlock}, true)
		th.CheckOK(resp)
		require.Len(t, inserted, 2)

		// export the board to an in-memory archive file
		buf, resp := th.Client.ExportBoardArchive(createdBoard.ID)
		th.CheckOK(resp)
		require.NotEmpty(t, buf)

		// verify the package contains the attachment exactly once and is a
		// valid, complete zip.
		zipReader, err := zip.NewReader(bytes.NewReader(buf), int64(len(buf)))
		require.NoError(t, err)
		attachmentEntries := 0
		var jsonlCount int
		for _, f := range zipReader.File {
			if strings.HasSuffix(f.Name, upload.FileID) {
				attachmentEntries++
				rc, errOpen := f.Open()
				require.NoError(t, errOpen)
				content, errRead := io.ReadAll(rc)
				require.NoError(t, errRead)
				require.NoError(t, rc.Close())
				require.Equal(t, "attachment-bytes", string(content))
			}
			if strings.HasSuffix(f.Name, "board.jsonl") {
				jsonlCount++
			}
		}
		require.Equal(t, 1, attachmentEntries, "attachment must be published exactly once")
		require.Equal(t, 1, jsonlCount)

		// re-open the task history by re-importing the same package
		resp = th.Client.ImportArchive(model.GlobalTeamID, bytes.NewReader(buf))
		th.CheckOK(resp)
		require.NoError(t, resp.Error)

		boardsImported, err := th.Server.App().GetBoardsForUserAndTeam(th.GetUser1().ID, model.GlobalTeamID, true)
		require.NoError(t, err)
		require.Len(t, boardsImported, 1)
		boardImported := boardsImported[0]
		require.Equal(t, "多视图活动看板", boardImported.Title)

		blocksImported, err := th.Server.App().GetBlocksForBoard(boardImported.ID)
		require.NoError(t, err)

		// the five source blocks are restored once each; no duplicated nested blocks
		require.Len(t, blocksImported, 5)

		titles := make(map[string]int)
		attachmentFileIDs := make(map[string]int)
		for _, b := range blocksImported {
			titles[b.Title]++
			if b.Type == model.TypeImage || b.Type == model.TypeAttachment {
				var fileID string
				if id, ok := b.Fields["fileId"].(string); ok {
					fileID = id
				} else if id, ok := b.Fields["attachmentId"].(string); ok {
					fileID = id
				}
				attachmentFileIDs[fileID]++
			}
		}

		require.Equal(t, 1, titles["普通中文标题"])
		require.Equal(t, 1, titles["=1+2"])
		require.Equal(t, 1, titles["+1 活动预算"])
		require.Len(t, attachmentFileIDs, 1)
		for fileID, count := range attachmentFileIDs {
			require.NotEmpty(t, fileID)
			require.Equal(t, 1, count, "each attachment block must reference the restored file once")
		}
	})
}
