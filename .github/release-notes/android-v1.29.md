Recordings longer than 2.5 hours are now refused before upload, with a clear message instead of a long wait.

- **2.5-hour limit on imported recordings** (#843). Picking a file longer than 2.5 hours shows 「錄音超過 2.5 小時，無法上傳。請剪短或分段後再上傳。」 and nothing is uploaded. The same message appears if Parley Cloud refuses the upload.
- **Re-transcription tells you when a recording is too long** (#843). Re-transcribing a recording over 2.5 hours, by hand or in the background, now marks the recording with 「錄音超過 2.5 小時，無法轉錄。」 and disables 重新轉錄, instead of reporting it as finished or dropping it silently.
- Underneath: every hosted upload now sends its audio length so the server can enforce the same limit.
