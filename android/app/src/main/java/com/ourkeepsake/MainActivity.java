package com.ourkeepsake;

import android.Manifest;
import android.app.DownloadManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

// (2026-07-13) Add native Downloads export & push notification bridge; was empty activity
public class MainActivity extends BridgeActivity {
    private static final String EXPORT_CHANNEL_ID = "keepsake_exports_channel";
    private static final int REQ_POST_NOTIFICATIONS = 4091;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createExportNotificationChannel();
        requestNotificationPermissionIfNeeded();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().addJavascriptInterface(new ExportBridge(this), "KeepsakeNativeExport");
        }
    }

    private void createExportNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                EXPORT_CHANNEL_ID,
                "Keepsake Exports",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Notifications for exported Our Keepsake backup files");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                    this,
                    new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    REQ_POST_NOTIFICATIONS
                );
            }
        }
    }

    private class ExportBridge {
        private final Context context;

        ExportBridge(Context context) {
            this.context = context;
        }

        @JavascriptInterface
        public String saveAndNotifyExport(String filename, String mimeType, String content) {
            try {
                byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
                String savedPath = "Downloads/Our Keepsake/" + filename;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Our Keepsake");
                    Uri uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri != null) {
                        try (OutputStream out = context.getContentResolver().openOutputStream(uri)) {
                            if (out != null) {
                                out.write(bytes);
                                out.flush();
                            }
                        }
                    }
                } else {
                    File dir = new File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                        "Our Keepsake"
                    );
                    if (!dir.exists()) {
                        dir.mkdirs();
                    }
                    File outFile = new File(dir, filename);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    savedPath = outFile.getAbsolutePath();
                }

                showExportNotification(filename);
                return savedPath;
            } catch (Exception e) {
                return "ERROR:" + e.getMessage();
            }
        }

        @JavascriptInterface
        public void openDownloadsFolder() {
            Intent intent = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(intent);
            } catch (Exception ignored) {
                // Fallback ignored
            }
        }

        private void showExportNotification(String filename) {
            Intent openDownloadsIntent = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
            openDownloadsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getActivity(
                context,
                (int) (System.currentTimeMillis() & 0x7FFFFFFF),
                openDownloadsIntent,
                flags
            );

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, EXPORT_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("Keepsake Backup Exported")
                .setContentText("Saved " + filename + " to Downloads/Our Keepsake. Tap to open folder.")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(
                    "Saved " + filename + " to Downloads/Our Keepsake. Tap to open the Downloads folder."
                ))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                            == PackageManager.PERMISSION_GRANTED) {
                NotificationManagerCompat.from(context).notify(
                    (int) (System.currentTimeMillis() & 0x7FFFFFFF),
                    builder.build()
                );
            }
        }
    }
}
