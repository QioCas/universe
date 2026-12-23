# universe

Trang web cá nhân chạy trên máy, vẽ các phiên làm việc với AI thành một vũ trụ 3D. Mỗi dự án là một ngôi sao; mỗi phiên AI, ghi chú hoặc lần chạy swarm là một hành tinh.

- **Vũ trụ**: không gian 3D, bấm vào hành tinh để xem chi tiết
- **Thống kê**: mức dùng Claude, opencode và agy theo ngày, dự án, model và phiên
- **Swarm**: bảng trao đổi của các nhóm agent
- **Ghi chú**: ghi chú Markdown, mở được bằng Obsidian
- **Thùng rác**: khôi phục hành tinh đã phá hủy

Repo này chỉ có mã nguồn và dữ liệu giả. Dữ liệu thật nằm ngoài repo, trên máy của bạn.

## Xem thử với dữ liệu giả

```sh
python3 -m http.server 8099 --bind 127.0.0.1 --directory web
```

Mở <http://127.0.0.1:8099/?mock=1>.

## Chạy với dữ liệu của bạn

Cần Python 3 (đã thử với 3.14) trên Linux, không phải cài thêm gói nào.

```sh
./universe               # mở http://127.0.0.1:4321
./universe --no-browser
```

Server chỉ nghe ở `127.0.0.1` và chỉ đọc log, không sửa log.

| Biến môi trường | Mặc định | Nội dung |
|---|---|---|
| `UNIVERSE_DATA_DIR` | `~/.local/share/universe` | Dữ liệu của trang |
| `UNIVERSE_IDEAS_DIR` | `~/repos/ideas` | Ghi chú |
| `UNIVERSE_REPOS_DIR` | `~/repos` | Nơi tìm bảng swarm |
| `UNIVERSE_CLAUDE_DIR` | `~/.claude/projects` | Log Claude Code |
| `UNIVERSE_OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | Dữ liệu opencode |
| `UNIVERSE_AGY_DB` | `~/.gemini/antigravity-cli/conversation_summaries.db` | Dữ liệu agy |

Tên dự án lấy từ thư mục ngay dưới `~/repos`. Nếu có thư mục chỉ để gom nhóm dự án, chép `config.example.json` thành `config.local.json` rồi ghi tên thư mục đó vào `group_dirs`.

## Phát triển

```sh
python3 -m unittest discover -s tests
```

API và cách tính mức dùng: [CONTRACT.md](CONTRACT.md). Thư viện kèm theo trong `web/vendor/`: Three.js, marked, DOMPurify, giữ giấy phép riêng của từng thư viện.

## Giấy phép

[MIT](LICENSE). Các thư viện trong `web/vendor/` theo giấy phép riêng của chúng.
