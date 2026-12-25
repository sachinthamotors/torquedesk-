package com.torquedesk.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.CancellationSignal;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.print.PageRange;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final String PREFERENCES = "torquedesk_app";
    private static final String SERVER_URL_KEY = "server_url";
    private static final int CAMERA_PERMISSION_REQUEST = 4101;
    private static final int FILE_CHOOSER_REQUEST = 4102;
    private static final int SAVE_FILE_REQUEST = 4103;
    private static final int INK = Color.rgb(28, 35, 48);
    private static final int MUTED = Color.rgb(97, 105, 119);
    private static final int ACCENT = Color.rgb(20, 132, 114);

    private LinearLayout screen;
    private WebView webView;
    private EditText serverAddress;
    private TextView setupError;
    private String appUrl;
    private String trustedOrigin;
    private ValueCallback<Uri[]> fileChooserCallback;
    private PermissionRequest pendingCameraRequest;
    private byte[] pendingFileBytes;
    private String pendingFileName;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.rgb(245, 246, 248));
        getWindow().setNavigationBarColor(Color.rgb(245, 246, 248));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getWindow().getDecorView().setSystemUiVisibility(
                getWindow().getDecorView().getSystemUiVisibility() | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }

        String savedUrl = getPreferences(MODE_PRIVATE).getString(SERVER_URL_KEY, "");
        if (savedUrl.isEmpty()) showServerSetup("");
        else loadTorqueDesk(savedUrl);
    }

    private int dp(float value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private TextView text(String value, float size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private void applySystemBarInsets(View root) {
        int baseLeft = root.getPaddingLeft();
        int baseTop = root.getPaddingTop();
        int baseRight = root.getPaddingRight();
        int baseBottom = root.getPaddingBottom();
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(baseLeft + insets.getSystemWindowInsetLeft(),
                baseTop + insets.getSystemWindowInsetTop(),
                baseRight + insets.getSystemWindowInsetRight(),
                baseBottom + insets.getSystemWindowInsetBottom());
            return insets;
        });
        root.requestApplyInsets();
    }

    private void showServerSetup(String previousAddress) {
        destroyWebView();
        screen = column();
        screen.setGravity(Gravity.CENTER_VERTICAL);
        screen.setPadding(dp(28), dp(28), dp(28), dp(28));
        screen.setBackgroundColor(Color.rgb(245, 246, 248));

        TextView title = text("TorqueDesk", 28, INK);
        title.setGravity(Gravity.CENTER);
        screen.addView(title, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView description = text("Connect to your dealership's secure TorqueDesk server.", 16, MUTED);
        description.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams descriptionLayout = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        descriptionLayout.topMargin = dp(12);
        screen.addView(description, descriptionLayout);

        serverAddress = new EditText(this);
        serverAddress.setSingleLine(true);
        serverAddress.setInputType(1 | 0x10);
        serverAddress.setHint("https://torquedesk.example.com");
        serverAddress.setText(previousAddress);
        serverAddress.setSelectAllOnFocus(true);
        LinearLayout.LayoutParams addressLayout = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        addressLayout.topMargin = dp(28);
        screen.addView(serverAddress, addressLayout);

        setupError = text("", 14, Color.rgb(176, 42, 55));
        LinearLayout.LayoutParams errorLayout = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errorLayout.topMargin = dp(8);
        screen.addView(setupError, errorLayout);

        Button connect = new Button(this);
        connect.setText("Connect");
        connect.setTextColor(Color.WHITE);
        connect.setBackgroundTintList(android.content.res.ColorStateList.valueOf(ACCENT));
        LinearLayout.LayoutParams connectLayout = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        connectLayout.topMargin = dp(12);
        screen.addView(connect, connectLayout);
        connect.setOnClickListener(view -> connectToServer());

        TextView securityNote = text("A hosted HTTPS server is required. The app will not send sign-in details to an insecure HTTP address.", 13, MUTED);
        securityNote.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams noteLayout = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        noteLayout.topMargin = dp(24);
        screen.addView(securityNote, noteLayout);
        setContentView(screen);
        applySystemBarInsets(screen);
    }

    private void connectToServer() {
        String value = serverAddress.getText().toString().trim();
        Uri uri = Uri.parse(value);
        String path = uri.getPath();
        boolean supportedPath = path == null || path.isEmpty() || "/".equals(path) ||
            "/APP".equals(path) || "/APP/".equals(path);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null ||
            (uri.getEncodedAuthority() != null && uri.getEncodedAuthority().contains("@")) ||
            uri.getQuery() != null || uri.getFragment() != null ||
            uri.getPort() == 0 || uri.getPort() > 65535 || !supportedPath) {
            setupError.setText("Enter the HTTPS address of the TorqueDesk server, such as https://torquedesk.example.com.");
            return;
        }

        appUrl = originOf(uri) + "/APP/";
        trustedOrigin = originOf(Uri.parse(appUrl));
        getPreferences(MODE_PRIVATE).edit().putString(SERVER_URL_KEY, appUrl).apply();
        openWebApp();
    }

    private void loadTorqueDesk(String url) {
        appUrl = url;
        trustedOrigin = originOf(Uri.parse(appUrl));
        openWebApp();
    }

    private String originOf(Uri uri) {
        if (uri.getScheme() == null || uri.getHost() == null) return "";
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        String formattedHost = host.indexOf(':') >= 0 ? "[" + host + "]" : host;
        int port = uri.getPort();
        boolean defaultPort = port == -1 || ("https".equals(scheme) && port == 443);
        return scheme + "://" + formattedHost + (defaultPort ? "" : ":" + port);
    }

    private void openWebApp() {
        destroyWebView();
        screen = column();
        screen.setBackgroundColor(Color.rgb(245, 246, 248));
        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(16), 0, dp(8), 0);
        TextView brand = text("TorqueDesk", 18, INK);
        toolbar.addView(brand, new LinearLayout.LayoutParams(0, dp(48), 1));

        Button menuButton = new Button(this);
        menuButton.setText("⋮");
        menuButton.setTextSize(24);
        menuButton.setContentDescription("App options");
        menuButton.setMinWidth(dp(48));
        menuButton.setMinHeight(dp(48));
        toolbar.addView(menuButton, new LinearLayout.LayoutParams(dp(48), dp(48)));
        menuButton.setOnClickListener(this::showAppMenu);
        screen.addView(toolbar);

        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) settings.setSafeBrowsingEnabled(true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleNavigation(Uri.parse(url));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showToast("Could not reach TorqueDesk. Check the server address and internet connection.");
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                showToast("The server's HTTPS certificate could not be verified.");
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> requestCameraPermission(request));
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;
                try {
                    Intent picker = params.createIntent();
                    startActivityForResult(picker, FILE_CHOOSER_REQUEST);
                    return true;
                } catch (ActivityNotFoundException | SecurityException error) {
                    fileChooserCallback = null;
                    callback.onReceiveValue(null);
                    showToast("No photo or file picker is available on this device.");
                    return false;
                }
            }
        });
        webView.addJavascriptInterface(new AndroidBridge(), "TorqueDeskAndroid");

        screen.addView(webView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(screen);
        applySystemBarInsets(screen);
        webView.loadUrl(appUrl);
    }

    private boolean handleNavigation(Uri uri) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("https".equals(scheme) && trustedOrigin.equals(originOf(uri))) return false;
        if ("https".equals(scheme) || "mailto".equals(scheme) || "tel".equals(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (ActivityNotFoundException error) {
                showToast("No app is available to open this link.");
            }
        } else {
            showToast("This link was blocked for security.");
        }
        return true;
    }

    private void requestCameraPermission(PermissionRequest request) {
        String[] resources = request.getResources();
        if (!trustedOrigin.equals(originOf(Uri.parse(request.getOrigin().toString()))) ||
            resources.length != 1 ||
            !PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0])) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
            return;
        }
        if (pendingCameraRequest != null) pendingCameraRequest.deny();
        pendingCameraRequest = request;
        requestPermissions(new String[] { Manifest.permission.CAMERA }, CAMERA_PERMISSION_REQUEST);
    }

    private void showAppMenu(View anchor) {
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add("Reload");
        menu.getMenu().add("Change server");
        menu.setOnMenuItemClickListener(item -> {
            if ("Reload".contentEquals(item.getTitle())) {
                if (webView != null) webView.reload();
            } else {
                getPreferences(MODE_PRIVATE).edit().remove(SERVER_URL_KEY).apply();
                showServerSetup(appUrl);
            }
            return true;
        });
        menu.show();
    }

    private void showToast(String message) {
        runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_LONG).show());
    }

    private void printHtmlDocument(String title, String html, String paper) {
        if (trustedOrigin == null || isFinishing()) return;
        WebView printView = new WebView(this);
        WebSettings settings = printView.getSettings();
        settings.setJavaScriptEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        printView.setWebViewClient(new WebViewClient() {
            private boolean started;

            @Override
            public void onPageFinished(WebView view, String url) {
                if (started) return;
                started = true;
                PrintManager printManager = (PrintManager) getSystemService(PRINT_SERVICE);
                if (printManager == null) {
                    printView.destroy();
                    showToast("Android printing is not available on this device.");
                    return;
                }
                String printTitle = title == null || title.trim().isEmpty() ? "TorqueDesk" : title.trim();
                PrintDocumentAdapter adapter = printView.createPrintDocumentAdapter(printTitle);
                PrintDocumentAdapter cleanupAdapter = new PrintDocumentAdapter() {
                    @Override
                    public void onLayout(PrintAttributes oldAttributes, PrintAttributes newAttributes,
                                         CancellationSignal cancellationSignal, LayoutResultCallback callback,
                                         Bundle extras) {
                        adapter.onLayout(oldAttributes, newAttributes, cancellationSignal, callback, extras);
                    }

                    @Override
                    public void onWrite(PageRange[] pages, ParcelFileDescriptor destination,
                                        CancellationSignal cancellationSignal, WriteResultCallback callback) {
                        adapter.onWrite(pages, destination, cancellationSignal, callback);
                    }

                    @Override
                    public void onFinish() {
                        adapter.onFinish();
                        printView.postDelayed(printView::destroy, 1000);
                    }
                };
                PrintAttributes.Builder attributes = new PrintAttributes.Builder()
                    .setColorMode(PrintAttributes.COLOR_MODE_MONOCHROME)
                    .setMinMargins(PrintAttributes.Margins.NO_MARGINS);
                if ("a4".equals(paper)) {
                    attributes.setMediaSize(PrintAttributes.MediaSize.ISO_A4);
                } else {
                    attributes.setMediaSize(new PrintAttributes.MediaSize(
                        "TORQUEDESK_RECEIPT_80MM", "80 mm receipt", 3150, 50000));
                }
                try {
                    printManager.print(printTitle, cleanupAdapter, attributes.build());
                } catch (RuntimeException error) {
                    printView.destroy();
                    showToast("Could not open the Android print dialog.");
                }
            }
        });
        printView.loadDataWithBaseURL(trustedOrigin + "/", html, "text/html", "UTF-8", null);
    }

    public final class AndroidBridge {
        @JavascriptInterface
        public void printHtml(String title, String html, String paper) {
            if (html == null || html.length() > 2_000_000) {
                showToast("This document is too large to print.");
                return;
            }
            runOnUiThread(() -> printHtmlDocument(title, html, "a4".equals(paper) ? "a4" : "receipt"));
        }

        @JavascriptInterface
        public void saveBase64File(String filename, String mimeType, String base64) {
            if (base64 == null || base64.length() > 4_000_000 ||
                !("text/csv".equals(mimeType) || "image/jpeg".equals(mimeType) ||
                    "image/png".equals(mimeType) || "image/webp".equals(mimeType))) {
                showToast("This file cannot be saved.");
                return;
            }
            final byte[] bytes;
            try {
                bytes = Base64.decode(base64, Base64.DEFAULT);
            } catch (IllegalArgumentException error) {
                showToast("The file data could not be read.");
                return;
            }
            if (bytes.length > 3_000_000) {
                showToast("This file is too large to save from the app.");
                return;
            }
            String safeName = filename == null ? "torquedesk-download" :
                filename.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
            if (safeName.trim().isEmpty()) safeName = "torquedesk-download";
            if (safeName.length() > 120) safeName = safeName.substring(0, 120);
            String saveName = safeName;
            runOnUiThread(() -> beginSaveFile(saveName, mimeType, bytes));
        }
    }

    private void beginSaveFile(String filename, String mimeType, byte[] bytes) {
        pendingFileBytes = bytes;
        pendingFileName = filename;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, filename);
        try {
            startActivityForResult(intent, SAVE_FILE_REQUEST);
        } catch (ActivityNotFoundException | SecurityException error) {
            pendingFileBytes = null;
            pendingFileName = null;
            showToast("No file-save location is available on this device.");
        }
    }

    private void destroyWebView() {
        if (webView == null) return;
        webView.stopLoading();
        webView.setWebChromeClient(null);
        webView.setWebViewClient(null);
        webView.destroy();
        webView = null;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != CAMERA_PERMISSION_REQUEST || pendingCameraRequest == null) return;
        PermissionRequest request = pendingCameraRequest;
        pendingCameraRequest = null;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED &&
            trustedOrigin.equals(originOf(Uri.parse(request.getOrigin().toString())));
        if (granted) request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
        else request.deny();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SAVE_FILE_REQUEST) {
            savePickedFile(resultCode, data);
            return;
        }
        if (requestCode != FILE_CHOOSER_REQUEST || fileChooserCallback == null) return;
        Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        fileChooserCallback.onReceiveValue(results);
        fileChooserCallback = null;
    }

    private void savePickedFile(int resultCode, Intent data) {
        byte[] bytes = pendingFileBytes;
        String filename = pendingFileName;
        pendingFileBytes = null;
        pendingFileName = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null || bytes == null) return;
        try (OutputStream output = getContentResolver().openOutputStream(data.getData(), "w")) {
            if (output == null) throw new IOException("Could not open the selected file.");
            output.write(bytes);
            output.flush();
            showToast("Saved " + filename + ".");
        } catch (IOException error) {
            showToast("Could not save the file: " + error.getMessage());
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (pendingCameraRequest != null) pendingCameraRequest.deny();
        if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
        pendingFileBytes = null;
        pendingFileName = null;
        destroyWebView();
        super.onDestroy();
    }
}
