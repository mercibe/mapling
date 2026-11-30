// SPDX-FileCopyrightText: 2026 Benoit Mercier
// SPDX-License-Identifier: GPL-3.0-or-later

package io.github.mercibe.mapling

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.icu.text.ListFormatter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Base64
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.method.LinkMovementMethod
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.util.Linkify
import android.util.Log
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.Toolbar
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.core.view.GravityCompat
import androidx.core.view.doOnNextLayout
import androidx.core.widget.TextViewCompat
import androidx.core.widget.doAfterTextChanged
import androidx.drawerlayout.widget.DrawerLayout
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.navigation.NavigationView
import io.github.mercibe.mapling.DraftStore.Draft
import io.github.mercibe.mapling.DraftStore.Found
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * The main screen: the map in a WebView, and a native menu (Preferences: PreferencesActivity).
 *
 * The core runs in the WebView and talks to this shell through JSON messages
 * (docs/BRIDGE.md). The shell opens documents and passes their bytes untouched.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var home: View
    private lateinit var recent: RecentMaps
    private lateinit var nodeBar: View
    private lateinit var drafts: DraftStore
    private var coreReady = false
    private var requestCount = 0

    /** The open document: changes only when the core has accepted a new one. */
    private var document: Uri? = null
    private var documentName = ""
    private var documentTitle = "" // the root's text (core's `title`)

    /**
     * Fingerprint of the content the open map is based on: the bytes read, then the bytes
     * of each successful save. A restored draft keeps its own, so that a change made
     * elsewhere is still reported next time.
     */
    private var base = ""
    private var dirty = false

    /**
     * Saving without the user asking (Preferences, read at each use: turned off, a save already
     * planned does not happen): AUTO_SAVE_DELAY_MS after the last change,
     * and when the app goes to the background. Paused for the open map after a change made
     * elsewhere or a failed write: the user then saves, and chooses (see autoSaves).
     */
    private var autoSavePaused = false
    private val autoSaveTimer = Runnable { autoSave() }

    /** Reads of the open map's file in progress (checkFile): those started before a change are ignored. */
    private val fileReads = FileReads()

    /** The current watch for a newer version of the open map (see watchForNewerVersion). */
    @Volatile private var newerVersionWatch: Any? = null

    /** Fingerprint of the version made elsewhere the user was told about: not asked again. */
    private var keptOver: String? = null

    /** Whether the user was told that the open map's file can no longer be read: told once. */
    private var unreadableTold = false

    /** What the core reports, to enable the commands (docs/BRIDGE.md, section 5). */
    private var mapReadOnly = false
    private var mapVersion = "" // as written in the file, e.g. "freeplane 1.12.15"
    private var canUndo = false
    private var canRedo = false
    private var selection: JSONObject? = null
    /** The note shown over the map (core's `noteChanged`: `id`, `title`, `editable`, `editing`, `previous`, `next`), else null. */
    private var note: JSONObject? = null

    /**
     * Leaving the map once a given save has been written (Save in leaveMap): tied to that
     * save request and its document, so that nothing else can set it off later.
     */
    private class LeaveAfterSave(val requestId: String, val uri: Uri, val then: () -> Unit)

    private var leaveAfterSave: LeaveAfterSave? = null

    private lateinit var drawer: DrawerLayout

    /** "Back" with unsaved changes asks first (AndroidX, predictive back included). */
    private val backWhileModified = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = leaveMap(::finish)
    }

    /** "Back" closes the drawer first, when it is open. */
    /** "Back" while a note is shown goes back to the map. */
    private val backClosesNote = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = sendToCore(JSONObject().put("type", "closeNote"))
    }

    private val backClosesDrawer = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = drawer.closeDrawer(GravityCompat.START)
    }

    /** Messages shown in banners while they apply. */
    private var readOnlyReasons = listOf<String>() // warning codes of `loaded`
    private var hiddenNotice: String? = null // shown once per document, until dismissed
    private var draftsProtected = true

    /**
     * Document to reopen once the core is ready (the last map left open, or the one shown
     * before Android recreated the activity). Kept until it is loaded or cannot be: the
     * home screen stays hidden meanwhile, so that it does not flash before the map.
     */
    private var reopen: Uri? = null

    /**
     * The map shown when Android recreated the activity while the app kept running (a change
     * of language, for instance): its draft comes back without a question, since the user
     * never left it. After the process died, the question stays (see shownWhenSaved).
     */
    private var restoreWithoutAsking: Uri? = null

    /**
     * Documents lent by another app ("Open with", by their URI): for this session only, so
     * neither listed in the recent maps nor reopened at start. The value: whether writing
     * was lent too; if not, the map is read-only and can be saved as a copy.
     */
    private val lent = mutableMapOf<String, Boolean>()

    /**
     * Documents whose provider says they can be deleted (by URI), learned off the main thread
     * when they are read or written: Delete the map is shown only for those. The flag holds
     * where checked (Drive yes, OneDrive no, 2026-10-25), unlike the one for writing.
     */
    private val deletable = mutableSetOf<String>()

    /** Likewise, documents whose provider says they can be renamed (Drive and Dropbox yes, OneDrive no). */
    private val renamable = mutableSetOf<String>()

    /** What each pending `load` will open, by requestId: a refused load changes nothing. */
    private class PendingLoad(
        val uri: Uri,
        val name: String,
        val base: String,
        val discardDraft: Boolean,
        val restoredDraft: Boolean,
        val modified: Long?, // the provider's date when the file was read
        val ifRefused: (() -> Unit)?, // set: a version made elsewhere, loaded only if nothing is lost
    )

    private val pendingLoads = mutableMapOf<String, PendingLoad>()

    /**
     * Document each pending `save` request belongs to, by requestId (docs/BRIDGE.md, section 7),
     * with the fingerprint of the content its map was based on when the save was requested.
     */
    // copyName: as a copy; auto: not asked by the user (autoSave)
    private class SaveTarget(val uri: Uri, val base: String, val copyName: String?, val auto: Boolean)

    private val saveTargets = mutableMapOf<String, SaveTarget>()

    /** A save refused because of a change made elsewhere, while the user picks where to copy it. */
    private class PendingCopy(
        val document: Uri,
        val name: String,
        val saveId: Long,
        val bytes: ByteArray,
        val requestId: String?, // set: the save request, which leaving the map may wait for
    )

    private var pendingCopy: PendingCopy? = null

    /** A banner tells the user while unsaved changes are not protected by drafts. */
    private val protectionListener: (Boolean) -> Unit = { protected ->
        runOnUiThread {
            draftsProtected = protected
            render()
        }
    }

    @SuppressLint("SetJavaScriptEnabled") // the core is JavaScript; the page only runs our own code
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.main)
        webView = findViewById(R.id.map)
        home = findViewById(R.id.home)
        findViewById<View>(R.id.open_map).setOnClickListener { pickDocument() }
        findViewById<View>(R.id.new_map).setOnClickListener { newMap() }
        recent = RecentMaps.decode(preferences().getString(RECENT_MAPS, null))
        nodeBar = findViewById(R.id.node_bar)
        setUpToolbar()
        setUpNodeBar()
        keepClearOfSystemBars()
        WebView.setWebContentsDebuggingEnabled(isDebuggable())

        drafts = draftStore(applicationContext)
        drafts.watchProtection(protectionListener)
        // After Android recreated the screen, its document; on a fresh start, the last map
        // left open, unless it was closed (Close in the ☰ menu).
        reopen = (savedInstanceState?.getString(STATE_DOCUMENT) ?: preferences().getString(LAST_OPEN, null))
            ?.toUri()
        val viewed = lentDocument(intent) // also when Android recreates the activity: still lent
        if (savedInstanceState == null && viewed != null) reopen = viewed
        if (savedInstanceState != null && reopen?.toString() == shownWhenSaved) restoreWithoutAsking = reopen
        render() // the home screen stays hidden from the start while a map is to be reopened

        webView.settings.apply {
            javaScriptEnabled = true
            // The page needs nothing but what AssetServer serves.
            blockNetworkLoads = true
            allowFileAccess = false
            allowContentAccess = false
        }
        val server = AssetServer(assets)
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                server.respond(request)

            // The page exposes the native bridge: it never navigates anywhere.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(TAG, "${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                return true
            }
        }
        // Defined before the page loads, as docs/BRIDGE.md requires.
        webView.addJavascriptInterface(CoreToShell(), "MindShell")
        if (checkWebView()) webView.loadUrl(AssetServer.PAGE_URL)
    }

    /**
     * An old WebView (a device without the Play Store, for instance) would show a blank
     * page: say instead what to update, and close.
     */
    private fun checkWebView(): Boolean {
        val webViewPackage = WebView.getCurrentWebViewPackage()
        if (runsCore(webViewPackage?.versionName)) return true
        val name = webViewPackage?.applicationInfo?.loadLabel(packageManager) ?: ""
        MaterialAlertDialogBuilder(this)
            .setMessage(getString(R.string.webview_too_old, name, webViewPackage?.versionName, MIN_CHROMIUM))
            .setCancelable(false)
            .setPositiveButton(android.R.string.ok) { _, _ -> finish() }
            .show()
        return false
    }

    /** "Open with Mapling" while Mapling runs (a single instance: singleTask). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val viewed = lentDocument(intent) ?: return
        if (coreReady) leaveMap { open(viewed) } else reopen = viewed
    }

    /** The document another app asks Mapling to open, if any, recorded as lent. */
    private fun lentDocument(intent: Intent?): Uri? {
        if (intent?.action != Intent.ACTION_VIEW) return null
        val uri = intent.data ?: return null
        lent[uri.toString()] = intent.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0
        return uri
    }

    /**
     * The app may be killed at any time once in the background: ask for a draft now.
     * Only a precaution: the answer and its writing are asynchronous, and Android may stop
     * the process before they end. What is protected is the last draft actually written.
     */
    override fun onPause() {
        super.onPause()
        autoSave()
        if (document != null) sendToCore(JSONObject().put("type", "flushDraft"))
    }

    /** Back from another app, the open map or the recent maps may have been saved elsewhere meanwhile. */
    override fun onResume() {
        super.onResume()
        // Saving automatically may have just been turned on or off in Preferences.
        autoSaveLater(dirty)
        render() // the home screen too, when no map is open
        val open = document
        if (open != null && open != NEW_MAP) checkFile(open)
    }

    /** Only the document: the map itself is protected by its draft on disk. */
    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        (document ?: reopen)?.let { outState.putString(STATE_DOCUMENT, it.toString()) }
        // Not a map waiting for its draft question: the answer is the user's, even after a recreation.
        shownWhenSaved = (document ?: restoreWithoutAsking)?.toString()
    }

    override fun onDestroy() {
        webView.removeCallbacks(autoSaveTimer)
        newerVersionWatch = null
        fileReads.invalidate()
        // Unless a newer activity has already taken over.
        if (drafts.onProtectionChanged === protectionListener) drafts.watchProtection(null)
        webView.destroy()
        super.onDestroy()
    }

    // ---------- toolbar and menus ----------

    private fun setUpToolbar() {
        val toolbar = findViewById<Toolbar>(R.id.toolbar)
        setSupportActionBar(toolbar) // its ☰, or a note's back arrow: renderToolbar
        drawer = findViewById(R.id.drawer)
        // The drawer opens from ☰ only, which fills it: a swipe from the edge would show it
        // empty or out of date (with button navigation; with gestures, that swipe is "back").
        // Once open, it can be swiped closed.
        drawer.setDrawerLockMode(DrawerLayout.LOCK_MODE_LOCKED_CLOSED)
        drawer.addDrawerListener(object : DrawerLayout.SimpleDrawerListener() {
            override fun onDrawerOpened(drawerView: View) {
                backClosesDrawer.isEnabled = true
                drawer.setDrawerLockMode(DrawerLayout.LOCK_MODE_UNLOCKED)
            }

            override fun onDrawerClosed(drawerView: View) {
                backClosesDrawer.isEnabled = false
                drawer.setDrawerLockMode(DrawerLayout.LOCK_MODE_LOCKED_CLOSED)
            }
        })
        // The last added runs first: an open drawer closes before anything else.
        onBackPressedDispatcher.addCallback(this, backWhileModified)
        onBackPressedDispatcher.addCallback(this, backClosesNote)
        onBackPressedDispatcher.addCallback(this, backClosesDrawer)
    }

    /** Undo, redo and save, at hand (undo and redo hidden while a note is only read). */
    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        val tint = getColorStateList(R.color.toolbar_icon)
        for ((id, title, icon) in TOOLBAR_ACTIONS) {
            menu.add(Menu.NONE, id, Menu.NONE, title).apply {
                setIcon(icon)
                iconTintList = tint
                setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM)
            }
        }
        return true
    }

    override fun onPrepareOptionsMenu(menu: Menu): Boolean {
        val open = document != null
        // Under a note, undo and redo act on its text alone: hidden while it is only read.
        val noteRead = note?.optBoolean("editing") == false
        menu.findItem(MENU_UNDO).isVisible = open && !noteRead
        menu.findItem(MENU_REDO).isVisible = open && !noteRead
        menu.findItem(MENU_UNDO).isEnabled = canUndo
        menu.findItem(MENU_REDO).isEnabled = canRedo
        // A new map can be saved as it is: its first save gives it a file.
        menu.findItem(MENU_SAVE).isEnabled = dirty || document == NEW_MAP
        menu.findItem(MENU_SAVE).isVisible = open && !autoSaves()
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        when (item.itemId) {
            MENU_UNDO -> sendToCore(JSONObject().put("type", "undo"))
            MENU_REDO -> sendToCore(JSONObject().put("type", "redo"))
            MENU_SAVE -> save()
            else -> return super.onOptionsItemSelected(item)
        }
        return true
    }

    /**
     * A recent map in the drawer, on two lines: its root's text, then its file, smaller and
     * grey. Each is shortened to `width` pixels of `paint`, so that the root's text never
     * wraps and pushes the file out of the entry; unshortened until that width is known.
     */
    private fun recentLabel(entry: RecentMaps.Entry, paint: TextPaint? = null, width: Float = 0f): CharSequence {
        fun fit(text: String, scale: Float, where: TextUtils.TruncateAt): CharSequence =
            if (paint == null) text
            else TextUtils.ellipsize(text, TextPaint(paint).apply { textSize *= scale }, width, where)
        val title = oneLine(entry.title)
        if (title.isEmpty()) return fit(entry.name, 1f, TextUtils.TruncateAt.MIDDLE)
        val label = SpannableStringBuilder(fit(title, 1f, TextUtils.TruncateAt.END)).append('\n')
        val start = label.length
        label.append(fit(entry.name, DRAWER_FILE_SCALE, TextUtils.TruncateAt.MIDDLE))
        label.setSpan(RelativeSizeSpan(DRAWER_FILE_SCALE), start, label.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        label.setSpan(ForegroundColorSpan(getColor(R.color.menu_detail)), start, label.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        return label
    }

    /**
     * Once the drawer is laid out, its file names and the recent maps' labels are shortened to
     * the width their text really has there: it depends on the screen, the font and the
     * system's text size. Android's own middle ellipsis is not used: on Android 13, it left a
     * gap after the "…" and cut the name's end.
     */
    private fun fitDrawerTexts(navigation: View, file: TextView, items: List<Pair<MenuItem, RecentMaps.Entry>>) {
        file.text = TextUtils.ellipsize(file.text, file.paint, textWidth(file), TextUtils.TruncateAt.MIDDLE)
        val found = ArrayList<View>()
        for ((item, _) in items) {
            navigation.findViewsWithText(found, item.title, View.FIND_VIEWS_WITH_TEXT)
            val text = found.firstOrNull() as? TextView ?: continue
            for ((other, entry) in items) other.title = recentLabel(entry, text.paint, textWidth(text))
            return
        }
    }

    /** The width a text view gives its text, beside its icon and inside its padding. */
    private fun textWidth(view: TextView) = (view.width - view.totalPaddingLeft - view.totalPaddingRight).toFloat()

    /** The ☰ drawer, filled each time it opens: the open map, the commands, the recent maps, About. */
    private fun openDrawer() {
        val navigation = findViewById<NavigationView>(R.id.navigation)
        val open = document != null
        val header = navigation.getHeaderView(0) ?: navigation.inflateHeaderView(R.layout.drawer_header)
        header.visibility = if (open) View.VISIBLE else View.GONE
        val title = oneLine(documentTitle)
        header.findViewById<TextView>(R.id.drawer_title).text = title.ifEmpty { documentName }
        val file = header.findViewById<TextView>(R.id.drawer_file)
        file.text = if (title.isEmpty()) "" else documentName
        // Touching the open map's name tells more about it.
        header.setBackgroundResource(selectableBackground())
        header.setOnClickListener {
            drawer.closeDrawer(GravityCompat.START)
            showMapInfo()
        }

        val menu = navigation.menu
        menu.clear()
        val actions = mutableMapOf<Int, () -> Unit>()
        // Entries of different groups are separated by a line in the drawer.
        fun add(menu: Menu, label: CharSequence, icon: Int, enabled: Boolean, group: Int = COMMANDS, action: () -> Unit): MenuItem {
            val id = actions.size + 1
            actions[id] = action
            return menu.add(group, id, Menu.NONE, label).setIcon(icon).setEnabled(enabled)
        }
        add(menu, getString(R.string.open), R.drawable.ic_folder_open, coreReady) { leaveMap(::pickDocument) }
        // Back to the home screen: the opposite of Open (also in the ⋮ menu, with the map's commands).
        if (open) add(menu, getString(R.string.close), R.drawable.ic_close, true, action = ::closeMap)
        add(menu, getString(R.string.new_map), R.drawable.ic_note_add, coreReady) { leaveMap(::newMap) }
        val others = recent.entries.filter { it.document != document?.toString() }
        val recentItems = mutableListOf<Pair<MenuItem, RecentMaps.Entry>>()
        if (others.isNotEmpty()) {
            val section = menu.addSubMenu(R.string.recent_maps) // a titled section in the drawer
            for (entry in others) {
                val item = add(section, recentLabel(entry), R.drawable.ic_history, coreReady) {
                    leaveMap { open(entry.document.toUri()) }
                }
                item.actionView = removeButton(entry, ::openDrawer) // then the list, updated
                recentItems += item to entry
            }
        }
        add(menu, getString(R.string.preferences), R.drawable.ic_settings, true, group = ABOUT) {
            startActivity(Intent(this, PreferencesActivity::class.java))
        }
        add(menu, getString(R.string.about), R.drawable.ic_info, true, group = ABOUT) { showAbout() }

        navigation.setNavigationItemSelectedListener { item ->
            drawer.closeDrawer(GravityCompat.START)
            actions[item.itemId]?.invoke()
            true
        }
        navigation.doOnNextLayout { fitDrawerTexts(navigation, file, recentItems) }
        drawer.openDrawer(GravityCompat.START)
    }

    // ---------- information on the map ----------

    /**
     * What is known of the open map and its file. Not its folder: Android tells it only to
     * the system's file picker (MANAGE_DOCUMENTS), never to an app (checked with Drive,
     * OneDrive and Dropbox, 2026-10-25); the app that provides the file is shown instead.
     */
    private fun showMapInfo() {
        val uri = document ?: return
        if (uri == NEW_MAP) return mapInfoDialog(uri, null, null, null) // no file to ask about yet
        thread {
            val source = try {
                packageManager.resolveContentProvider(uri.authority!!, 0)?.applicationInfo?.loadLabel(packageManager)?.toString()
            } catch (e: Exception) {
                null
            }
            val size = try {
                contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_SIZE), null, null, null)?.use {
                    if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else null
                }
            } catch (e: Exception) {
                null
            }
            val modified = lastModified(uri)
            runOnUiThread { if (document == uri && !isFinishing) mapInfoDialog(uri, source, size, modified) }
        }
    }

    /** One line per thing known; what is not known is left out. */
    private fun mapInfoDialog(uri: Uri, source: String?, size: Long?, modified: Long?) {
        val lines = mutableListOf<String>()
        fun line(label: Int, value: String?) {
            if (!value.isNullOrEmpty()) lines.add(getString(label, value))
        }
        line(R.string.info_map, oneLine(documentTitle))
        line(R.string.info_file, documentName)
        line(R.string.info_source, source)
        line(R.string.info_size, size?.let { android.text.format.Formatter.formatShortFileSize(this, it) })
        line(R.string.info_modified, modified?.let { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it)) })
        line(R.string.info_format, mapVersion.replaceFirstChar { it.uppercase() })
        val status = mutableListOf<String>()
        if (uri.toString() in lent) status.add(getString(R.string.info_lent))
        if (mapReadOnly) status.add(getString(R.string.info_read_only))
        if (uri == NEW_MAP) status.add(getString(R.string.info_not_saved))
        else if (uri.toString() !in deletable) status.add(getString(R.string.info_not_deletable))
        val message = (listOf(lines.joinToString("\n")) + status).joinToString("\n\n")
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.map_info)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    // ---------- about ----------

    /** Version, copyright, license and no warranty (GPL section 5), with the licenses' texts. */
    private fun showAbout() {
        // "1.0.0 (2b7e7be*, 2026-11-02, debug)", and the WebView's version for bug reports.
        val details = listOf(getString(R.string.build_id), if (isDebuggable()) getString(R.string.debug_build) else "")
            .filter { it.isNotEmpty() }.joinToString(", ")
        val versionName = packageManager.getPackageInfo(packageName, 0).versionName
        val version = if (details.isEmpty()) versionName else "$versionName ($details)"
        val webView = WebView.getCurrentWebViewPackage()?.versionName ?: "?"
        // Two buttons fit on one line; the source code is a link in the text.
        val text = getString(R.string.about_text, version, webView) + "\n\n" + getString(R.string.source_code_link, SOURCE_URL)
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.app_name)
            .setMessage(text)
            .setPositiveButton(android.R.string.ok, null)
            .setNeutralButton(R.string.licenses) { _, _ -> showLicenses() }
            .show()
        dialog.findViewById<TextView>(android.R.id.message)?.let { message ->
            Linkify.addLinks(message, Linkify.WEB_URLS) // opened in the browser: the app itself never uses the network
            message.movementMethod = LinkMovementMethod.getInstance()
        }
    }

    private fun showLicenses() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.licenses)
            .setItems(LICENSES.map { getString(it.first) }.toTypedArray()) { _, which ->
                val (title, files) = LICENSES[which]
                val text = files.joinToString("\n\n") { file -> assets.open(file).bufferedReader().use { it.readText() } }
                MaterialAlertDialogBuilder(this).setTitle(title).setMessage(text).setPositiveButton(android.R.string.ok, null).show()
            }
            .show()
    }


    // ---------- leaving a modified map ----------

    /**
     * Before the map is left (another one opened, reloaded, closed, or the app quit):
     * with unsaved changes, save them, discard them (and their draft), or stay.
     */
    private fun leaveMap(then: () -> Unit) {
        val uri = document
        if (!dirty || uri == null) return then()
        if (autoSaves()) {
            save()?.let { requestId -> leaveAfterSave = LeaveAfterSave(requestId, uri, then) }
            return
        }
        MaterialAlertDialogBuilder(this)
            .setMessage(R.string.unsaved_changes)
            .setPositiveButton(R.string.save) { _, _ ->
                save()?.let { requestId -> leaveAfterSave = LeaveAfterSave(requestId, uri, then) }
            }
            .setNegativeButton(R.string.discard) { _, _ ->
                // The core still holds the changes: closing the map first makes the shell
                // ignore any draft it may still send for them (onPause asks for one).
                drafts.submit(uri.toString(), null)
                close()
                then()
            }
            .setNeutralButton(android.R.string.cancel, null)
            .show()
    }

    // ---------- commands on the selected node ----------

    private fun setUpNodeBar() {
        findViewById<ImageButton>(R.id.edit_link).setOnClickListener { selection?.takeIf { !mapReadOnly }?.let(::editLink) }
        findViewById<ImageButton>(R.id.add_child).setOnClickListener { nodeCommand("addChild") }
        findViewById<ImageButton>(R.id.add_sibling).setOnClickListener { nodeCommand("addSibling") }
        findViewById<ImageButton>(R.id.delete_node).setOnClickListener { deleteSelected() }
        findViewById<ImageButton>(R.id.delete_note).setOnClickListener { deleteNote() }
        findViewById<ImageButton>(R.id.more).setOnClickListener { showMore() }
        // Any node's note is read, even on a node without one or in a read-only map.
        findViewById<ImageButton>(R.id.open_note).setOnClickListener { selection?.let { openNote(it.getString("id")) } }
        findViewById<ImageButton>(R.id.previous_note).setOnClickListener { note?.let { openNote(it.optString("previous")) } }
        findViewById<ImageButton>(R.id.next_note).setOnClickListener { note?.let { openNote(it.optString("next")) } }
        findViewById<ImageButton>(R.id.edit_note).setOnClickListener {
            note?.let { sendToCore(JSONObject().put("type", "editNote").put("editing", !it.optBoolean("editing"))) }
        }
        for ((id, format) in FORMAT_BUTTONS) {
            findViewById<ImageButton>(id).setOnClickListener {
                sendToCore(JSONObject().put("type", "formatNote").put("format", format))
            }
        }
    }

    /**
     * The map, as it is now, in a new file the user picks (the current name offered); then
     * the map worked on. A map lent read-only goes by its own way, so that the copy is editable.
     */
    private fun saveAs() {
        when {
            lent[document?.toString()] == false -> pickLentCopy()
            document == NEW_MAP -> save() // its first save asks where already
            else -> save(copyName = documentName)
        }
    }

    /**
     * Renames the map's file where it is (no file picker), once the map is saved: a draft
     * would otherwise have to follow the document to its new address.
     */
    private fun renameMap() {
        val uri = document ?: return
        if (!dirty) return askNewName(uri)
        val saveFirst: () -> Unit = { save()?.let { requestId -> leaveAfterSave = LeaveAfterSave(requestId, uri) { askNewName(uri) } } }
        if (autoSaves()) return saveFirst() // without asking, as when leaving
        MaterialAlertDialogBuilder(this)
            .setMessage(R.string.rename_save_first)
            .setPositiveButton(R.string.save_and_rename) { _, _ -> saveFirst() }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    /** The file's name without ".mm", ready to edit; ".mm" is added back. */
    private fun askNewName(uri: Uri) {
        val field = android.widget.EditText(this).apply {
            setText(documentName.removeSuffix(".mm"))
            setSingleLine()
            selectAll()
        }
        val frame = android.widget.FrameLayout(this).apply {
            setPadding(dp(24), dp(8), dp(24), 0)
            addView(field)
        }
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.rename_title)
            .setView(frame)
            .setPositiveButton(R.string.rename_button) { _, _ ->
                val name = field.text.toString().trim().replace("/", "-")
                if (name.isNotEmpty() && "$name.mm" != documentName) rename(uri, "$name.mm")
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
        field.requestFocus()
        dialog.window?.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE)
    }

    /**
     * Off the main thread. The provider may give the document a new address: the recent
     * maps, the map reopened at start and what is known of the document then follow it.
     */
    private fun rename(uri: Uri, name: String) {
        // Modal while the provider answers (a second or two): the map stays as saved until the
        // end, so that closing it if its new address is out of reach loses nothing.
        val wait = MaterialAlertDialogBuilder(this).setMessage(R.string.renaming).setCancelable(false).show()
        thread {
            val renamed = try {
                DocumentsContract.renameDocument(contentResolver, uri, name)
            } catch (e: Exception) {
                Log.w(TAG, "Cannot rename $uri", e)
                null
            }
            // Dropbox gives the renamed file a new address, and Android does not pass Mapling's
            // access on to it (checked on a Pixel, 2026-10-30): then it cannot even be read.
            val shown = renamed?.let {
                try {
                    displayName(it)
                } catch (e: Exception) {
                    Log.w(TAG, "No access to the renamed $it", e)
                    null
                }
            }
            Log.i(TAG, "Renamed to $shown: same address ${renamed == uri}, $renamed")
            if (shown != null) learnFlags(renamed)
            runOnUiThread {
                wait.dismiss()
                if (renamed == null) return@runOnUiThread alert(R.string.error_rename)
                if (shown == null) return@runOnUiThread renamedOutOfReach(uri)
                if (document == uri) {
                    document = renamed
                    documentName = shown
                    newerVersionWatch = null // the old address
                }
                if (recent.entries.any { it.document == uri.toString() }) {
                    val told = recent.hiddenContentTold(uri.toString())
                    recent.remove(uri.toString())
                    putFirstInRecent(renamed, shown, documentTitle)
                    if (told) recent.tellHiddenContent(renamed.toString())
                }
                storeRecent()
                if (renamed != uri) releaseAccess(uri) // the old address no longer leads anywhere
                render()
                toast(getString(R.string.map_renamed))
            }
        }
    }

    /**
     * A web link touched on a node: opened by the phone's browser, not by Mapling, which has
     * no network access. Checked by the core already (http or https only); checked again here.
     */
    private fun openLink(url: String) {
        if (!isWebLink(url)) return
        val uri = url.toUri()
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: android.content.ActivityNotFoundException) {
            alert(R.string.error_no_browser)
        }
    }

    /** At opening only, a last check of what the core sends (an http or https address). */
    private fun isWebLink(text: String): Boolean {
        val uri = text.toUri()
        return (uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrEmpty()
    }

    /**
     * The selected node's link, as the user types it: offered from its current link (without
     * the https:// the core adds back), or else from the first web address in its text. A text
     * that is not a web address is said so, as it will not be shown as a link: the core tells,
     * by its own rules (MindCore.typedLink, MindCore.webLink), so that the note says exactly
     * that. Removing it is offered when there is one.
     */
    private fun editLink(node: JSONObject) {
        val id = node.getString("id")
        val current = if (node.isNull("link")) null else node.getString("link")
        val offered = if (current != null) node.getString("linkAsTyped") else if (node.isNull("textLink")) "" else node.getString("textLink")
        val field = android.widget.EditText(this).apply {
            setText(offered)
            setSingleLine()
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            hint = "example.com" // an address needs no scheme: the core adds https://
            selectAll()
        }
        val note = TextView(this).apply {
            setText(R.string.link_not_web)
            textSize = 13f
            setTextColor(getColor(R.color.menu_detail))
            visibility = View.GONE
        }
        var asked = "" // the text last asked about: an older answer is ignored
        fun check() {
            val text = field.text.toString().trim()
            asked = text
            if (text.isEmpty()) {
                note.visibility = View.GONE
                return
            }
            webView.evaluateJavascript("MindCore.webLink(MindCore.typedLink(${JSONObject.quote(text)}, ${current?.let(JSONObject::quote)}))") { shown ->
                if (text == asked) note.visibility = if (shown == "null") View.VISIBLE else View.GONE
            }
        }
        check()
        field.doAfterTextChanged { check() }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(8), dp(24), 0)
            addView(field)
            addView(note)
        }
        fun send(link: Any) = sendToCore(JSONObject().put("type", "setLink").put("id", id).put("link", link))
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(if (current == null) R.string.add_link_title else R.string.edit_link_title)
            .setView(content)
            .setPositiveButton(android.R.string.ok) { _, _ -> send(field.text.toString()) }
            .setNegativeButton(android.R.string.cancel, null)
        if (current != null) dialog.setNeutralButton(R.string.remove_link) { _, _ -> send(JSONObject.NULL) }
        dialog.show().window?.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE)
        field.requestFocus()
    }

    /** Close, asking first if unsaved: the map is no longer reopened at start. */
    private fun closeMap() {
        leaveMap {
            // A lent map never was reopened at start; the one before it still is.
            if (document?.toString() !in lent) preferences().edit { remove(LAST_OPEN) }
            close()
        }
    }

    /** Renamed, but no longer reachable under its new address: closed, forgotten, and said so. */
    private fun renamedOutOfReach(uri: Uri) {
        if (document == uri) close()
        forget(uri)
        alert(R.string.renamed_out_of_reach)
    }

    /**
     * The less frequent commands, in a panel from the bottom: on the selected node (only
     * with one), then on the map, deleting it last.
     */
    private fun showMore() {
        val uri = document ?: return
        val sheet = BottomSheetDialog(this)
        val list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(8), 0, dp(16))
        }
        fun title(text: Int) = list.addView(TextView(this).apply {
            setText(text)
            setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleSmall)
            setTextColor(getColor(R.color.menu_detail))
            setPadding(dp(24), dp(16), dp(24), dp(8))
        })
        fun entry(text: Int, icon: Int, enabled: Boolean = true, action: () -> Unit) = list.addView(TextView(this).apply {
            setText(text)
            textSize = 16f
            setTextColor(getColor(R.color.message_text))
            setCompoundDrawablesRelativeWithIntrinsicBounds(icon, 0, 0, 0)
            TextViewCompat.setCompoundDrawableTintList(this, getColorStateList(R.color.menu_icon))
            compoundDrawablePadding = dp(20)
            gravity = Gravity.CENTER_VERTICAL
            minHeight = dp(48)
            setPadding(dp(24), 0, dp(24), 0)
            isEnabled = enabled
            alpha = if (enabled) 1f else 0.38f
            setBackgroundResource(selectableBackground())
            setOnClickListener {
                sheet.dismiss()
                action()
            }
        })
        // Centers the selected node, or the root: always at hand to find the map again.
        title(R.string.more_map)
        entry(R.string.center, R.drawable.ic_filter_center_focus, enabled = note == null) { sendToCore(JSONObject().put("type", "center")) }
        entry(R.string.map_info, R.drawable.ic_info) { showMapInfo() }
        // A new map has no file yet: nothing to read again.
        if (uri != NEW_MAP) entry(R.string.reload, R.drawable.ic_refresh) { leaveMap { open(uri) } }
        entry(R.string.save_as, R.drawable.ic_save) { saveAs() }
        if (uri.toString() in renamable) entry(R.string.rename, R.drawable.ic_edit) { renameMap() }
        entry(R.string.close, R.drawable.ic_close) { closeMap() }
        // Last, out of the way of the frequent ones; shown only where it applies.
        if (uri.toString() in deletable) entry(R.string.delete_map, R.drawable.ic_delete) { confirmDeleteMap() }
        sheet.setContentView(list)
        sheet.show()
    }

    /** Commands name their target, taken from the latest selectionChanged (docs/BRIDGE.md). */
    private fun nodeCommand(type: String) {
        val node = selection ?: return
        sendToCore(JSONObject().put("type", type).put("id", node.getString("id")))
    }

    /**
     * A key pressed on the map, with a physical keyboard (docs/BRIDGE.md, shortcut): the
     * command runs only when its button or menu entry could be used now, as on the web.
     */
    private fun runShortcut(command: String, direction: String) {
        // Also while a note is shown: the core sends these from it too.
        when (command) {
            "undo" -> { if (canUndo) sendToCore(JSONObject().put("type", "undo")); return }
            "redo" -> { if (canRedo) sendToCore(JSONObject().put("type", "redo")); return }
            "save" -> { if (dirty || document == NEW_MAP) save(); return }
        }
        if (note != null) return // the note's other keys are read by the core
        val node = selection.takeIf { !mapReadOnly }
        val notRoot = node != null && !node.getBoolean("root")
        when (command) {
            "addChild" -> if (node != null) nodeCommand("addChild")
            "addSibling" -> if (notRoot) nodeCommand("addSibling")
            "deleteNode" -> if (notRoot) deleteSelected()
            "moveNode" -> if (notRoot) sendToCore(JSONObject().put("type", "moveNode").put("id", node!!.getString("id")).put("direction", direction))
            "zoomIn", "zoomOut" -> sendToCore(JSONObject().put("type", command))
            "editLink" -> if (node != null) editLink(node)
            "followLink" -> selection?.takeIf { !it.isNull("link") }?.let { followLink(it.getString("link")) }
            "openNote" -> selection?.let { openNote(it.getString("id")) }
        }
    }

    /** Shows a node's note, read, over the map; the core selects the node and centers it. */
    private fun openNote(id: String) {
        if (id.isNotEmpty()) sendToCore(JSONObject().put("type", "openNote").put("id", id))
    }

    /** Removes the note shown, once confirmed; the note stays shown, empty and read. */
    private fun deleteNote() {
        val id = note?.optString("id")?.takeIf { it.isNotEmpty() } ?: return
        val dialog = MaterialAlertDialogBuilder(this)
            .setMessage(R.string.confirm_delete_note)
            .setPositiveButton(R.string.delete) { _, _ -> sendToCore(JSONObject().put("type", "deleteNote").put("id", id)) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(getColor(R.color.danger))
    }

    /**
     * Opens a node's link as written in the map: the core gives the address its icon opens
     * (MindCore.webLink, normalized: "HTTPS://example.org" gives "https://example.org/"),
     * or null for a link that is not a web one, which is then ignored.
     */
    private fun followLink(link: String) {
        webView.evaluateJavascript("MindCore.webLink(${JSONObject.quote(link)})") { shown ->
            (JSONTokener(shown).nextValue() as? String)?.let(::openLink)
        }
    }

    /** Asks first when the branch holds content that is not shown, with a summary of it. */
    private fun deleteSelected() {
        val node = selection ?: return
        val branch = node.getJSONObject("branch")
        val hidden = branch.getJSONObject("hidden")
        if (hidden.length() == 0) return sendDelete(node)
        val items = mutableListOf<String>()
        val descendants = branch.getInt("descendants")
        if (descendants > 0) items += resources.getQuantityString(R.plurals.count_descendants, descendants, descendants)
        for ((kind, plural) in HIDDEN_KINDS) {
            val count = hidden.optInt(kind)
            if (count > 0) items += resources.getQuantityString(plural, count, count)
        }
        MaterialAlertDialogBuilder(this)
            .setMessage(getString(R.string.confirm_delete, ListFormatter.getInstance().format(items)))
            .setPositiveButton(R.string.delete_node) { _, _ -> sendDelete(node) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    /**
     * Sends back the revision the decision was based on: if the map changed since, the core
     * refuses it (OUTDATED_COMMAND) and the user, told so, starts again from what is shown now.
     */
    private fun sendDelete(node: JSONObject) {
        sendToCore(
            JSONObject().put("type", "deleteNode").put("requestId", "r${++requestCount}")
                .put("id", node.getString("id")).put("revision", node.getInt("revision")),
        )
    }

    /** Shows what can be done now: the map or the home screen, and the enabled commands. */
    private fun render() {
        val open = document != null
        webView.visibility = if (open) View.VISIBLE else View.INVISIBLE
        home.visibility = if (open || reopen != null) View.GONE else View.VISIBLE
        if (!open) renderHome()
        // Shown whenever a map is open (its ⋮ applies to read-only maps too), so that the map
        // does not jump at each selection.
        nodeBar.visibility = if (open) View.VISIBLE else View.GONE
        val shown = note
        findViewById<View>(R.id.format_bar).visibility = if (shown?.optBoolean("editing") == true) View.VISIBLE else View.GONE
        // A task list has no HTML form: offered for Markdown notes only.
        findViewById<View>(R.id.format_task_list).visibility =
            if (shown?.optString("format") == "markdown") View.VISIBLE else View.GONE
        renderToolbar()
        val node = selection.takeIf { !mapReadOnly }
        val root = node?.getBoolean("root") ?: true
        val onMap = if (shown == null) View.VISIBLE else View.GONE
        val onNote = if (shown != null) View.VISIBLE else View.GONE
        for (id in listOf(R.id.delete_node, R.id.edit_link, R.id.open_note, R.id.add_child, R.id.add_sibling)) {
            findViewById<View>(id).visibility = onMap
        }
        for (id in listOf(R.id.delete_note, R.id.previous_note, R.id.edit_note, R.id.next_note)) {
            findViewById<View>(id).visibility = onNote
        }
        findViewById<View>(R.id.edit_link).apply {
            isEnabled = node != null
            val label = getString(if (node == null || node.isNull("link")) R.string.add_link else R.string.edit_link)
            contentDescription = label
            tooltipText = label
        }
        findViewById<View>(R.id.open_note).isEnabled = selection != null
        findViewById<View>(R.id.add_child).isEnabled = node != null
        findViewById<View>(R.id.add_sibling).isEnabled = !root
        findViewById<View>(R.id.delete_node).isEnabled = !root
        findViewById<View>(R.id.delete_note).isEnabled = !mapReadOnly && shown?.optBoolean("hasNote") == true
        findViewById<View>(R.id.previous_note).isEnabled = shown != null && !shown.isNull("previous")
        findViewById<View>(R.id.next_note).isEnabled = shown != null && !shown.isNull("next")
        // A pencil to edit the note read, an eye to read the note edited.
        val editing = shown?.optBoolean("editing") == true
        findViewById<ImageButton>(R.id.edit_note).apply {
            isEnabled = editing || shown?.optBoolean("editable") == true
            setImageResource(if (editing) R.drawable.ic_visibility else R.drawable.ic_edit)
            val label = getString(if (editing) R.string.read_note else R.string.edit_note)
            contentDescription = label
            tooltipText = label
        }
        renderMessages()
        renderHints()
        backWhileModified.isEnabled = dirty && document != null
        backClosesNote.isEnabled = note != null
        invalidateOptionsMenu()
    }

    /** ☰ for the drawer; while a note is shown, a back arrow and its node's text instead. */
    private fun renderToolbar() {
        val toolbar = findViewById<Toolbar>(R.id.toolbar)
        val shown = note
        supportActionBar?.setDisplayShowTitleEnabled(shown != null)
        toolbar.title = shown?.let { oneLine(it.optString("title")) }
        toolbar.setNavigationIcon(if (shown != null) R.drawable.ic_arrow_back else R.drawable.ic_menu)
        toolbar.setNavigationContentDescription(if (shown != null) R.string.close_note else R.string.menu)
        toolbar.setNavigationOnClickListener {
            if (note != null) sendToCore(JSONObject().put("type", "closeNote")) else openDrawer()
        }
    }

    /** Open, new, and the recent maps: one gesture to go back to a map. */
    private fun renderHome() {
        findViewById<View>(R.id.open_map).isEnabled = coreReady
        findViewById<View>(R.id.new_map).isEnabled = coreReady
        val list = findViewById<LinearLayout>(R.id.recent_list)
        list.removeAllViews()
        findViewById<View>(R.id.recent_title).visibility = if (recent.entries.isEmpty()) View.GONE else View.VISIBLE
        val details = mutableListOf<Pair<RecentMaps.Entry, TextView>>()
        for (entry in recent.entries) {
            val row = LinearLayout(this).apply {
                gravity = Gravity.CENTER_VERTICAL
                isEnabled = coreReady
                isClickable = true
                setBackgroundResource(selectableBackground())
                setOnClickListener { open(entry.document.toUri()) }
            }
            // The root's text, then the file's name and, once known, when it was last saved.
            val texts = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(0, dp(10), 0, dp(10))
            }
            val title = oneLine(entry.title)
            texts.addView(TextView(this).apply {
                text = title.ifEmpty { entry.name }
                textSize = 16f
                maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
                setTextColor(getColor(R.color.message_text))
            })
            val detail = TextView(this).apply {
                text = if (title.isEmpty()) "" else entry.name
                textSize = 13f
            }
            texts.addView(detail)
            row.addView(texts, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(removeButton(entry) {})
            details.add(entry to detail)
            list.addView(row)
        }
        showModifiedDates(details)
    }

    /**
     * The date each recent map was last saved, here or elsewhere, as its provider reports it
     * (for Drive, once the file reached the server). Asked off the main thread, since a
     * provider may be slow; a map whose provider gives no date shows none.
     */
    private fun showModifiedDates(details: List<Pair<RecentMaps.Entry, TextView>>) {
        if (details.isEmpty()) return
        val format = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT)
        thread {
            val start = System.currentTimeMillis()
            for ((entry, detail) in details) {
                val date = lastModified(entry.document.toUri())?.let { format.format(Date(it)) } ?: continue
                runOnUiThread { detail.text = if (detail.text.isEmpty()) date else "${detail.text} · $date" }
            }
            Log.i(TAG, "Modification dates of ${details.size} recent maps in ${System.currentTimeMillis() - start} ms")
        }
    }

    /** Off the main thread: records whether the provider says this document can be deleted, renamed. */
    private fun learnFlags(uri: Uri) {
        val flags = try {
            contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_FLAGS), null, null, null)?.use {
                if (it.moveToFirst() && !it.isNull(0)) it.getInt(0) else 0
            } ?: 0
        } catch (e: Exception) {
            0 // no flags: nothing offered
        }
        fun record(set: MutableSet<String>, flag: Int) = if (flags and flag != 0) set.add(uri.toString()) else set.remove(uri.toString())
        runOnUiThread {
            record(deletable, DocumentsContract.Document.FLAG_SUPPORTS_DELETE)
            record(renamable, DocumentsContract.Document.FLAG_SUPPORTS_RENAME)
        }
    }

    private fun lastModified(uri: Uri): Long? = try {
        contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_LAST_MODIFIED), null, null, null)?.use {
            if (it.moveToFirst() && !it.isNull(0)) it.getLong(0).takeIf { time -> time > 0 } else null
        }
    } catch (e: Exception) {
        Log.w(TAG, "No modification date for $uri", e)
        null
    }

    private fun selectableBackground(): Int {
        val value = android.util.TypedValue()
        theme.resolveAttribute(android.R.attr.selectableItemBackground, value, true)
        return value.resourceId
    }

    private fun renderMessages() {
        val messages = findViewById<LinearLayout>(R.id.messages)
        messages.removeAllViews()
        for (code in readOnlyReasons) {
            READ_ONLY_TEXTS[code]?.let { messages.addView(banner(getString(it), R.color.message_warning)) }
        }
        if (lent[document?.toString()] == false) {
            val copy = R.string.save_copy to ::pickLentCopy
            messages.addView(banner(getString(R.string.lent_read_only), R.color.message_warning, action = copy))
        }
        hiddenNotice?.let {
            messages.addView(banner(it, R.color.message_info) { hiddenNotice = null; render() })
        }
        if (!draftsProtected) messages.addView(banner(getString(R.string.drafts_not_protected), R.color.message_warning))
        if (autoSavePaused && PreferencesActivity.autoSave(this)) {
            messages.addView(banner(getString(R.string.auto_save_paused), R.color.message_warning, action = R.string.save to { save() }))
        }
    }

    /** While a node with a lock or a dot is selected, what the mark means; nothing otherwise. */
    private fun renderHints() {
        val hints = findViewById<LinearLayout>(R.id.hints)
        hints.removeAllViews()
        if (note != null) return // the map is behind the note
        val node = selection ?: return
        if (!node.getBoolean("textEditable") && !mapReadOnly) {
            hints.addView(hint(getString(R.string.hint_locked), R.drawable.mark_lock))
        }
        val hidden = node.getJSONObject("hidden")
        val items = HIDDEN_KINDS.mapNotNull { (kind, plural) ->
            hidden.optInt(kind).takeIf { it > 0 }?.let { resources.getQuantityString(plural, it, it) }
        }
        if (items.isNotEmpty()) {
            hints.addView(hint(getString(R.string.hint_hidden, ListFormatter.getInstance().format(items)), R.drawable.mark_dot))
        }
    }

    /** A message across the screen; with `action`, a text button does it; with `dismiss`, a button closes it. */
    private fun banner(
        text: String, color: Int, action: Pair<Int, () -> Unit>? = null, dismiss: (() -> Unit)? = null,
    ): View {
        val row = LinearLayout(this)
        row.setBackgroundColor(getColor(color))
        row.gravity = Gravity.CENTER_VERTICAL
        row.addView(messageText(text), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        if (action != null) {
            val button = Button(this, null, android.R.attr.borderlessButtonStyle)
            button.setText(action.first)
            button.setTextColor(getColor(R.color.forest))
            button.setOnClickListener { action.second() }
            row.addView(button)
        }
        if (dismiss != null) {
            val close = ImageButton(this, null, android.R.attr.borderlessButtonStyle)
            close.setImageResource(R.drawable.ic_close)
            close.imageTintList = getColorStateList(R.color.message_text)
            close.contentDescription = getString(R.string.dismiss)
            close.tooltipText = getString(R.string.dismiss)
            close.setOnClickListener { dismiss() }
            row.addView(close, LinearLayout.LayoutParams(dp(48), dp(48)))
        }
        return row
    }

    /** An explanation preceded by the very mark it explains. */
    private fun hint(text: String, mark: Int): View = messageText(text).apply {
        setBackgroundColor(getColor(R.color.message_hint))
        setCompoundDrawablesRelativeWithIntrinsicBounds(mark, 0, 0, 0)
        compoundDrawablePadding = dp(8)
    }

    private fun messageText(text: String) = TextView(this).apply {
        this.text = text
        textSize = 14f
        setTextColor(getColor(R.color.message_text))
        setPadding(dp(12), dp(8), dp(12), dp(8))
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    // ---------- opening a document ----------

    private fun pickDocument() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*") // providers disagree on the type of .mm files
        openPicker.launch(intent)
    }

    /**
     * The system's file picker, then `then` with the document picked (null: none) and the
     * access granted with it. The generic contract keeps our intents and the result's flags,
     * which the typed ones (OpenDocument, CreateDocument) drop. Registered with the activity.
     */
    private fun picker(then: (uri: Uri?, flags: Int) -> Unit) =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            then(result.data?.data.takeIf { result.resultCode == RESULT_OK }, result.data?.flags ?: 0)
        }

    private val openPicker = picker { uri, flags ->
        if (uri != null) {
            keepAccess(uri, flags)
            open(uri)
        }
    }

    private val lentCopyPicker = picker { uri, flags ->
        val lentUri = document?.takeIf { lent[it.toString()] == false }
        if (uri != null && lentUri != null) {
            keepAccess(uri, flags)
            writeLentCopy(lentUri, uri)
        }
    }

    private val copyPicker = picker { uri, flags ->
        val copy = pendingCopy ?: return@picker
        pendingCopy = null
        if (uri == null) { // the map stays modified, protected by its draft
            copy.requestId?.let(::giveUpLeaving)
            return@picker
        }
        keepAccess(uri, flags)
        saveWriter.execute { writeTo(uri, copy.saveId, copy.bytes, requestId = copy.requestId, copy = copy) }
    }

    /** Keeps the right to read and write the document after the process dies or the phone restarts. */
    private fun keepAccess(uri: Uri, flags: Int) {
        val modes = flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        try {
            contentResolver.takePersistableUriPermission(uri, modes)
        } catch (e: SecurityException) {
            Log.w(TAG, "No persistable access to $uri", e)
        }
    }

    /** The number of documents an app may keep access to is limited: give back what is no longer listed. */
    private fun releaseAccess(uri: Uri) {
        try {
            contentResolver.releasePersistableUriPermission(
                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
        } catch (e: SecurityException) {
            Log.w(TAG, "No access to release for $uri", e)
        }
    }

    /**
     * A recent map that cannot be read may be gone (moved, deleted, access withdrawn) or only
     * out of reach for now (a provider offline): providers do not tell which (Drive reports
     * both as a missing file), so the user decides. The map is named as Map info names it:
     * at start, nothing else on screen tells which one it is.
     */
    private fun offerToForget(entry: RecentMaps.Entry) {
        val which = listOfNotNull(
            oneLine(entry.title).takeIf { it.isNotEmpty() }?.let { getString(R.string.info_map, it) },
            entry.name.takeIf { it.isNotEmpty() }?.let { getString(R.string.info_file, it) },
        )
        val unreadable = getString(R.string.map_unreadable)
        MaterialAlertDialogBuilder(this)
            .setMessage(if (which.isEmpty()) unreadable else which.joinToString("\n") + "\n\n" + unreadable)
            .setPositiveButton(R.string.remove_from_list) { _, _ -> forget(entry.document.toUri()) }
            .setNegativeButton(R.string.keep, null)
            .show()
    }

    /** The document now open goes first in the recent maps; those that no longer fit give back their access. */
    private fun putFirstInRecent(uri: Uri, name: String, title: String) {
        recent.opened(uri.toString(), name, title, System.currentTimeMillis()).forEach { releaseAccess(it.toUri()) }
    }

    /**
     * The recent maps show the title of what the file holds: the current title only once
     * the map is unmodified (opened, saved, or changes undone). A title changed and then
     * discarded never reaches them.
     */
    private fun recentTitleIsSaved() {
        val uri = document ?: return
        recent.retitle(uri.toString(), documentTitle)
        storeRecent()
    }

    private fun recentTitle(uri: Uri) = recent.entries.find { it.document == uri.toString() }?.title.orEmpty()

    /** Keeps the recent maps, and the document open now as the one to reopen at start. */
    private fun storeRecent() {
        preferences().edit {
            putString(RECENT_MAPS, recent.encode())
            // A lent map is not reopened at start: its access ends with the session.
            if (document?.toString() !in lent) putString(LAST_OPEN, document?.toString())
        }
    }

    /**
     * At the end of a recent map's entry: removes it from the list, once confirmed (the file
     * itself is left as it is), then `removed`.
     */
    private fun removeButton(entry: RecentMaps.Entry, removed: () -> Unit): ImageButton {
        val button = ImageButton(this, null, android.R.attr.borderlessButtonStyle)
        button.setImageResource(R.drawable.ic_delete)
        // Smaller and grey: a secondary action, beside the entry's own icon and text.
        button.scaleType = ImageView.ScaleType.FIT_CENTER
        button.setPadding(dp(15), dp(15), dp(15), dp(15))
        button.imageTintList = getColorStateList(R.color.menu_detail)
        // 48 dp square: the style's minimum width (88 dp) would take room from the text.
        button.minimumWidth = dp(48)
        button.layoutParams = ViewGroup.LayoutParams(dp(48), dp(48))
        button.contentDescription = getString(R.string.remove_recent)
        button.tooltipText = getString(R.string.remove_recent)
        button.setOnClickListener {
            val name = oneLine(entry.title).ifEmpty { entry.name }
            MaterialAlertDialogBuilder(this)
                .setMessage(getString(R.string.remove_recent_question, name))
                .setPositiveButton(R.string.remove) { _, _ ->
                    forget(entry.document.toUri())
                    removed()
                }
                .setNegativeButton(android.R.string.cancel, null)
                .show()
        }
        return button
    }

    /** Deletes the open map's file, once confirmed; unsaved changes go with it. */
    private fun confirmDeleteMap() {
        val uri = document ?: return
        // As in the recent maps: the root's text, then the file's name.
        val title = oneLine(documentTitle)
        var message = if (title.isEmpty()) getString(R.string.delete_map_question, documentName)
        else getString(R.string.delete_titled_map_question, title, documentName)
        if (dirty) message += "\n\n" + getString(R.string.delete_map_unsaved)
        val dialog = MaterialAlertDialogBuilder(this)
            .setMessage(message)
            .setPositiveButton(R.string.delete) { _, _ -> deleteMap(uri) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
        // In red where it is about to happen: the action cannot be undone.
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(getColor(R.color.danger))
    }

    /** Off the main thread (Drive may ask its server); then the map is closed and forgotten. */
    private fun deleteMap(uri: Uri) {
        thread {
            val deleted = try {
                DocumentsContract.deleteDocument(contentResolver, uri)
            } catch (e: Exception) {
                Log.w(TAG, "Cannot delete $uri", e)
                false
            }
            Log.i(TAG, "Deleted: $deleted, $uri")
            runOnUiThread {
                if (!deleted) return@runOnUiThread alert(R.string.error_delete)
                if (document == uri) close()
                drafts.submit(uri.toString(), null)
                forget(uri)
                toast(getString(R.string.map_deleted))
            }
        }
    }

    /** A map removed from the recent maps is not reopened at start either. */
    private fun forget(uri: Uri) {
        recent.remove(uri.toString())
        val preferences = preferences()
        preferences.edit {
            putString(RECENT_MAPS, recent.encode())
            if (preferences.getString(LAST_OPEN, null) == uri.toString()) remove(LAST_OPEN)
        }
        releaseAccess(uri)
        render()
    }

    private fun preferences() = getSharedPreferences(PREFERENCES, MODE_PRIVATE)

    // ---------- creating a map ----------

    /**
     * A new map opens at once, from the core's template (as Freeplane writes one), with no
     * file yet: where and under which name are asked at its first save, as in any editor.
     * Until then, its document is NEW_MAP, which keys its draft.
     */
    private fun newMap() = open(NEW_MAP)

    /**
     * Reads the document off the main thread (a provider such as Drive may download it
     * first), with its draft if it has one, and offers to restore it.
     */
    private fun open(uri: Uri) {
        thread {
            try {
                val fileless = uri == NEW_MAP
                val (bytes, modified) = if (fileless) assets.open(NEW_MAP_TEMPLATE).use { it.readBytes() } to null else readFile(uri)
                if (!fileless) learnFlags(uri)
                val name = if (fileless) "" else displayName(uri)
                val base = DraftStore.fingerprint(bytes)
                val found = drafts.read(uri.toString())
                Log.i(TAG, "Opened $name: ${bytes.size} bytes, ${if (fileless) "no file" else describe(uri)}, draft: ${found.javaClass.simpleName}, $uri")
                runOnUiThread {
                    val shownBefore = uri == restoreWithoutAsking
                    restoreWithoutAsking = null // once, for the map shown before the recreation
                    when (found) {
                        // Unless the file changed meanwhile: then the user is told, and chooses.
                        is Found.Present -> if (shownBefore && found.draft.base == base) {
                            load(uri, name, found.draft.bytes, found.draft.base, modified, restoredDraft = true)
                        } else {
                            offerDraft(uri, name, bytes, base, modified, found.draft)
                        }
                        is Found.Unreadable -> {
                            toast(getString(R.string.draft_unreadable))
                            load(uri, name, bytes, base, modified)
                        }
                        // A new map left unmodified, or given up, has nothing to restore: the home screen
                        // instead; unless only the screen was recreated, the map still in front of the user.
                        Found.None -> if (fileless && reopen == uri && !shownBefore) stopReopening() else load(uri, name, bytes, base, modified)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Cannot read $uri", e)
                runOnUiThread {
                    if (reopen == uri) stopReopening()
                    val entry = recent.entries.find { it.document == uri.toString() }
                    if (entry != null) offerToForget(entry) else alert(R.string.error_read)
                }
            }
        }
    }

    /** Restore or discard: either way, the draft is deleted only once a map is loaded. */
    private fun offerDraft(uri: Uri, name: String, bytes: ByteArray, base: String, modified: Long?, draft: Draft) {
        val time = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(draft.time))
        var message = getString(R.string.draft_message, time)
        if (base != draft.base) message += "\n\n" + getString(R.string.draft_document_changed)
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.draft_title)
            .setMessage(message)
            .setCancelable(false)
            .setPositiveButton(R.string.restore) { _, _ -> load(uri, name, draft.bytes, draft.base, modified, restoredDraft = true) }
            .setNegativeButton(R.string.discard) { _, _ -> load(uri, name, bytes, base, modified, discardDraft = true) }
            .show()
    }

    private fun displayName(uri: Uri): String =
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: uri.lastPathSegment.orEmpty()

    private fun load(
        uri: Uri,
        name: String,
        bytes: ByteArray,
        base: String,
        modified: Long?,
        restoredDraft: Boolean = false,
        discardDraft: Boolean = false,
        ifRefused: (() -> Unit)? = null,
    ) {
        val requestId = "r${++requestCount}"
        pendingLoads[requestId] = PendingLoad(uri, name, base, discardDraft, restoredDraft, modified, ifRefused)
        sendToCore(
            JSONObject()
                .put("type", "load")
                .put("requestId", requestId)
                .put("name", name)
                .put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                .put("readOnly", lent[uri.toString()] == false) // lent without writing
                .put("restoredDraft", restoredDraft)
                .put("onlyIfUnmodified", ifRefused != null)
                .put("locale", resources.configuration.locales[0].toLanguageTag()),
        )
    }

    private fun loaded(load: PendingLoad, message: JSONObject) {
        reopen = null
        document = load.uri
        documentName = load.name
        documentTitle = message.optString("title")
        base = load.base
        autoSavePaused = false
        mapReadOnly = message.getBoolean("readOnly")
        mapVersion = message.optString("mapVersion")
        val warnings = message.getJSONArray("warnings")
        readOnlyReasons = List(warnings.length()) { warnings.getJSONObject(it).getString("code") }
        if (load.uri.toString() !in lent && load.uri != NEW_MAP) {
            // A restored draft is not saved yet: the recent maps keep the title of the file.
            val fileTitle = if (load.restoredDraft) recentTitle(load.uri) else documentTitle
            putFirstInRecent(load.uri, load.name, fileTitle)
        }
        hiddenNotice = hiddenNotice(load.uri, message.getJSONArray("hiddenContent"))
        storeRecent()
        Log.i(TAG, "Loaded ${load.name}, based on ${load.base.take(8)}")
        if (load.discardDraft) drafts.submit(load.uri.toString(), null)
        if (load.ifRefused != null) toast(getString(R.string.map_updated))
        fileReads.invalidate()
        keptOver = null
        unreadableTold = false
        watchForNewerVersion(load.uri, load.modified)
        // The previous map's save is not this one's. A dirtyChanged may follow: it plans again.
        autoSaveLater(dirty)
        render()
        // Shown by render: the map takes the keys of a physical keyboard, which would otherwise
        // go to the first button (☰) until the map is touched.
        webView.requestFocus()
    }

    /**
     * Drive serves the copy it has cached, and fetches a newer one only once the file is
     * read; it then reports the newer date within seconds, but tells no one (checked on a
     * Pixel, 2026-10-25). So, for a while after the file is read, its date is asked again:
     * when it changes, the file is read again.
     */
    private fun watchForNewerVersion(uri: Uri, modified: Long?) {
        val watch = Any()
        newerVersionWatch = watch
        if (modified == null) return
        thread {
            repeat(NEWER_VERSION_CHECKS) {
                Thread.sleep(NEWER_VERSION_INTERVAL_MS)
                if (newerVersionWatch !== watch) return@thread
                val now = lastModified(uri)
                if (now != null && now != modified) {
                    runOnUiThread { if (newerVersionWatch === watch) checkFile(uri) }
                    return@thread
                }
            }
        }
    }

    /**
     * Reads the open map's file again, off the main thread: if it no longer holds what the
     * map is based on, it was changed elsewhere; otherwise, watch for a newer version.
     */
    private fun checkFile(uri: Uri) {
        val ticket = fileReads.ticket(uri.toString())
        thread {
            val start = System.currentTimeMillis()
            val (bytes, modified) = try {
                readFile(uri)
            } catch (e: Exception) {
                Log.w(TAG, "Cannot read $uri again", e)
                runOnUiThread { if (fileReads.applies(ticket, document?.toString()) && !isFinishing) fileUnreadable() }
                return@thread
            }
            val version = DraftStore.fingerprint(bytes)
            Log.i(TAG, "Read again in ${System.currentTimeMillis() - start} ms: ${version.take(8)}, based on ${base.take(8)}")
            runOnUiThread {
                when {
                    !fileReads.applies(ticket, document?.toString()) || isFinishing -> {} // another map, or saved, loaded or closed since
                    version == base || version == keptOver -> watchForNewerVersion(uri, modified)
                    else -> changedElsewhere(uri, bytes, version, modified)
                }
            }
        }
    }

    /** Off the main thread: the content, and the date its provider gave for it (see FileSnapshot). */
    private fun readFile(uri: Uri): Pair<ByteArray, Long?> {
        val file = FileSnapshot.take({ lastModified(uri) }, { contentResolver.openInputStream(uri)!!.use { it.readBytes() } })
        return file.bytes to file.modified
    }

    /**
     * Deleted, moved, or out of reach for now: Drive tells none of these apart (it serves a
     * file put in its trash as any other). Told once per map opened, since being offline
     * would otherwise tell it at each return to the app.
     */
    private fun fileUnreadable() {
        if (unreadableTold) return
        unreadableTold = true
        pauseAutoSave() // told once: no banner later for the same trouble
        val dialog = MaterialAlertDialogBuilder(this).setTitle(R.string.file_unreadable_title)
        if (dirty) {
            dialog.setMessage(getString(R.string.file_unreadable) + "\n\n" + getString(R.string.file_unreadable_changes))
                .setPositiveButton(R.string.save_copy) { _, _ -> save(copyName = copyName()) }
                .setNegativeButton(R.string.keep_editing, null)
        } else {
            dialog.setMessage(R.string.file_unreadable).setPositiveButton(android.R.string.ok, null)
        }
        dialog.show()
    }

    /**
     * Unmodified, the map shows the version made elsewhere. Modified, the user chooses now,
     * rather than when saving. Only the core can tell for sure: a text being typed, or just
     * validated, is not in `dirty` yet (docs/BRIDGE.md, `onlyIfUnmodified`).
     */
    private fun changedElsewhere(uri: Uri, bytes: ByteArray, version: String, modified: Long?) {
        val choose = { if (document == uri && !isFinishing) offerChangedElsewhere(uri, bytes, version, modified) }
        if (dirty) choose() else load(uri, documentName, bytes, version, modified, ifRefused = choose)
    }

    /** A copy keeps both versions, reloading drops the changes. */
    private fun offerChangedElsewhere(uri: Uri, bytes: ByteArray, version: String, modified: Long?) {
        keptOver = version // coming back from picking a copy must not ask again
        pauseAutoSave() // the user chooses: saving will ask again
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.conflict_title)
            .setMessage(R.string.changed_elsewhere)
            .setCancelable(false)
            .setPositiveButton(R.string.save_copy) { _, _ -> save(copyName = copyName()) }
            .setNeutralButton(R.string.reload) { _, _ -> load(uri, documentName, bytes, version, modified, discardDraft = true) }
            .setNegativeButton(R.string.keep_editing, null) // saving will ask again
            .show()
    }

    /** The map to reopen cannot be read or loaded: the home screen is shown instead. */
    private fun stopReopening() {
        reopen = null
        render()
    }

    /** Back to the screen with no map. The core keeps the map until the next load. */
    private fun close() {
        newerVersionWatch = null
        fileReads.invalidate()
        webView.removeCallbacks(autoSaveTimer)
        autoSavePaused = false
        document = null
        documentName = ""
        documentTitle = ""
        selection = null
        note = null // the core closes it with the next map
        readOnlyReasons = listOf()
        hiddenNotice = null
        render()
    }

    /**
     * "This map contains notes and icons that are not shown here. They are kept.":
     * told once per document, the first time it is opened with such content. Remembered
     * in the recent maps, so forgotten with the document when it leaves them.
     */
    private fun hiddenNotice(uri: Uri, kinds: org.json.JSONArray): String? {
        if (kinds.length() == 0 || recent.hiddenContentTold(uri.toString())) return null
        recent.tellHiddenContent(uri.toString())
        val names = List(kinds.length()) { getString(KIND_NAMES.getValue(kinds.getString(it))) }
        return getString(R.string.hidden_notice, ListFormatter.getInstance().format(names))
    }

    // ---------- drafts (docs/BRIDGE.md, section 6) ----------

    /** A draft concerns the map loaded now: its document is fixed here, before any writing. */
    private fun keepDraft(message: JSONObject) {
        val uri = document ?: return
        val bytes = if (message.isNull("data")) null else Base64.decode(message.getString("data"), Base64.NO_WRAP)
        val draft = bytes?.let { Draft(uri.toString(), documentName, base, System.currentTimeMillis(), it) }
        Log.i(TAG, "Draft of $documentName: ${bytes?.let { "${it.size} bytes, based on ${base.take(8)}" } ?: "delete"}")
        drafts.submit(uri.toString(), draft)
        // Drafts come at most a second after each change, then once a second at most:
        // the map is saved once they stop.
        autoSaveLater(bytes != null)
    }

    // ---------- saving automatically (Preferences) ----------

    /** Whether the open map is saved without the user asking: never a new map, nor one that cannot be written. */
    private fun autoSaves(): Boolean {
        val uri = document ?: return false
        return PreferencesActivity.autoSave(this) && !autoSavePaused && uri != NEW_MAP && !mapReadOnly && lent[uri.toString()] != false
    }

    /** Saves AUTO_SAVE_DELAY_MS from now, unless put off again; or not at all once `modified` is false. */
    private fun autoSaveLater(modified: Boolean) {
        webView.removeCallbacks(autoSaveTimer)
        if (modified && autoSaves()) webView.postDelayed(autoSaveTimer, AUTO_SAVE_DELAY_MS)
    }

    private fun autoSave() {
        webView.removeCallbacks(autoSaveTimer)
        if (dirty && autoSaves()) save(auto = true)
    }

    /**
     * A change made elsewhere, or a file that cannot be read or written: no question every few
     * seconds, a banner, and the disk again. Only for the map still open; returns whether it is.
     */
    private fun pauseAutoSave(uri: Uri? = document): Boolean {
        if (uri == null || uri != document) return false
        Log.i(TAG, "Automatic saving paused for $documentName")
        autoSavePaused = true
        render()
        return true
    }

    // ---------- saving (docs/BRIDGE.md, section 6) ----------

    /** Returns the request's id, or null with no document open. As a copy, the user picks where. */
    private fun save(copyName: String? = null, auto: Boolean = false): String? {
        val uri = document ?: return null
        webView.removeCallbacks(autoSaveTimer) // this save makes it needless (Ctrl+S while it waits)
        val requestId = "r${++requestCount}"
        // A new map's first save is a copy too: the user picks where, its root's text offered.
        val name = copyName ?: newFileName(documentTitle, getString(R.string.new_map)).takeIf { uri == NEW_MAP }
        saveTargets[requestId] = SaveTarget(uri, base, name, auto)
        sendToCore(JSONObject().put("type", "save").put("requestId", requestId))
        return requestId
    }

    /**
     * Writes the bytes of a `saveData` to its own document, then confirms with `saved`;
     * unless the document was changed elsewhere since its map was read or saved: then
     * nothing is written, and the user chooses.
     */
    private fun write(message: JSONObject) {
        val requestId = message.getString("requestId")
        val target = saveTargets.remove(requestId) ?: return
        val saveId = message.getLong("saveId")
        val bytes = Base64.decode(message.getString("data"), Base64.NO_WRAP)
        if (target.copyName != null) return pickCopy(target.uri, saveId, bytes, target.copyName, requestId)
        saveWriter.execute {
            val current = try {
                contentResolver.openInputStream(target.uri)!!.use { DraftStore.fingerprint(it.readBytes()) }
            } catch (e: Exception) {
                Log.w(TAG, "Cannot read ${target.uri} before writing", e) // never write blindly
                runOnUiThread {
                    giveUpLeaving(requestId)
                    if (target.auto) pauseAutoSave(target.uri) else alert(R.string.error_write)
                }
                return@execute
            }
            if (!writeCheck.unchanged(target.uri.toString(), current, target.base)) {
                Log.i(TAG, "Not written: changed elsewhere (${current.take(8)}, based on ${target.base.take(8)})")
                runOnUiThread {
                    giveUpLeaving(requestId) // the user decides again, once the conflict is settled
                    if (!target.auto) {
                        if (!isDestroyed) offerConflict(target.uri, saveId, bytes)
                    } else if (pauseAutoSave(target.uri)) {
                        keptOver = current // told by the banner: coming back must not ask again
                    }
                }
                return@execute
            }
            writeTo(target.uri, saveId, bytes, requestId = requestId, auto = target.auto)
        }
    }

    /** Save a copy (recommended: nothing is lost), overwrite, or cancel. */
    private fun offerConflict(uri: Uri, saveId: Long, bytes: ByteArray) {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.conflict_title)
            .setMessage(R.string.conflict_message)
            .setCancelable(false)
            .setPositiveButton(R.string.save_copy) { _, _ -> pickCopy(uri, saveId, bytes, copyName()) }
            .setNeutralButton(R.string.overwrite) { _, _ -> saveWriter.execute { writeTo(uri, saveId, bytes) } }
            .setNegativeButton(android.R.string.cancel, null) // the map stays modified
            .show()
    }

    /** A map lent without writing, kept as a copy where the user picks: then an ordinary map. */
    private fun pickLentCopy() {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(MAP_TYPE)
            .putExtra(Intent.EXTRA_TITLE, documentName)
        lentCopyPicker.launch(intent)
    }

    /**
     * Read-only, the map is unmodified: the copy is the lent file's content, loaded as
     * written rather than read back: Dropbox serves no content for a moment after a write
     * (checked on a Pixel, 2026-10-25).
     */
    private fun writeLentCopy(lentUri: Uri, copy: Uri) {
        thread {
            try {
                val bytes = contentResolver.openInputStream(lentUri)!!.use { it.readBytes() }
                contentResolver.openOutputStream(copy, "wt")!!.use { it.write(bytes) }
                val name = displayName(copy)
                learnFlags(copy)
                runOnUiThread { load(copy, name, bytes, DraftStore.fingerprint(bytes), modified = null) }
            } catch (e: Exception) {
                Log.w(TAG, "Cannot copy $lentUri to $copy", e)
                runOnUiThread { alert(R.string.error_write) }
            }
        }
    }

    /** The name offered for a copy kept beside a version made elsewhere: "Map (copy).mm". */
    private fun copyName() = getString(R.string.copy_name, mapTitle(documentName)) + ".mm"

    /** Where the user picks, with `name` offered; once written, the copy is the map worked on. */
    private fun pickCopy(uri: Uri, saveId: Long, bytes: ByteArray, name: String, requestId: String? = null) {
        pendingCopy = PendingCopy(uri, name, saveId, bytes, requestId)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(MAP_TYPE)
            .putExtra(Intent.EXTRA_TITLE, name)
        copyPicker.launch(intent)
    }

    /**
     * Writes on the save writer's thread, then confirms with `saved`. A `copy` becomes the
     * open document, like "save as": the map is now based on the copy, and the original's
     * draft is deleted, since the copy holds the changes.
     */
    private fun writeTo(
        uri: Uri, saveId: Long, bytes: ByteArray, requestId: String? = null, copy: PendingCopy? = null, auto: Boolean = false,
    ) {
        val start = System.currentTimeMillis()
        try {
            contentResolver.openOutputStream(uri, "wt")!!.use { it.write(bytes) }
        } catch (e: Exception) {
            Log.w(TAG, "Cannot write $uri", e)
            runOnUiThread {
                requestId?.let(::giveUpLeaving) // the map stays open, still modified
                if (auto) pauseAutoSave(uri) else alert(R.string.error_write)
            }
            return
        }
        val written = DraftStore.fingerprint(bytes)
        writeCheck.wrote(uri.toString(), written)
        // The copy is written: a provider failing to tell its name must not stop the save.
        if (copy != null) learnFlags(uri)
        val name = copy?.let {
            try {
                displayName(uri)
            } catch (e: Exception) {
                Log.w(TAG, "No name for $uri", e)
                it.name
            }
        }
        runOnUiThread {
            if (isDestroyed) return@runOnUiThread // its map is gone with it
            if (copy != null && name != null && document == copy.document) {
                document = uri
                documentName = name
                newerVersionWatch = null // the original's
                drafts.submit(copy.document.toString(), null)
                // The copy is now the map worked on: listed first, and reopened at start.
                putFirstInRecent(uri, name, documentTitle)
                if (recent.hiddenContentTold(copy.document.toString())) recent.tellHiddenContent(uri.toString())
                storeRecent()
                render()
            }
            sendToCore(JSONObject().put("type", "saved").put("saveId", saveId)) {
                // The core has handled `saved`, and its dirtyChanged, if any, is already
                // handled too: leave only if the map is now unmodified.
                val leave = leaveAfterSave?.takeIf { it.requestId == requestId } ?: return@sendToCore
                leaveAfterSave = null
                // A copy that took the place of the map left (a new map's first save) is that map.
                val sameMap = document == leave.uri || (copy?.document == leave.uri && document == uri)
                if (!dirty && sameMap) leave.then()
            }
            if (document == uri) {
                // The document now holds these bytes. A draft left by later changes must
                // be based on them, even if no change follows: ask for it again.
                base = written
                if (autoSavePaused) {
                    autoSavePaused = false // the user settled what paused it, by saving
                    render()
                }
                fileReads.invalidate()
                Log.i(TAG, "Saved: now based on ${written.take(8)}")
                sendToCore(JSONObject().put("type", "flushDraft"))
            }
            if (!auto) toast(getString(R.string.saved))
        }
        Log.i(TAG, "Wrote ${bytes.size} bytes in ${System.currentTimeMillis() - start} ms: ${describe(uri)}")
    }

    /**
     * Size, modification date and write support, as the provider reports them (test traces).
     * A trace never decides anything: if the provider cannot tell, it says so and goes on.
     */
    private fun describe(uri: Uri): String {
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_FLAGS,
        )
        return try {
            contentResolver.query(uri, columns, null, null, null)?.use {
                if (!it.moveToFirst()) return@use null
                if (it.isNull(2)) return@use "size=${it.getLong(0)}, lastModified=${it.getLong(1)}, no flags"
                val flags = it.getInt(2)
                val writable = flags and DocumentsContract.Document.FLAG_SUPPORTS_WRITE != 0
                val deletable = flags and DocumentsContract.Document.FLAG_SUPPORTS_DELETE != 0
                "size=${it.getLong(0)}, lastModified=${it.getLong(1)}, flags=$flags, writable=$writable, deletable=$deletable"
            } ?: "no metadata"
        } catch (e: Exception) {
            "no metadata ($e)"
        }
    }

    // ---------- bridge (docs/BRIDGE.md, section 3) ----------

    /**
     * `handled`, if given, runs on the main thread once the core has handled the message:
     * the messages it sent in return (through MindShell.send) have been posted before.
     */
    private fun sendToCore(message: JSONObject, handled: (() -> Unit)? = null) {
        message.put("v", 1)
        val script = "MindCore.receive(${JSONObject.quote(message.toString())})"
        webView.evaluateJavascript(script, handled?.let { { _: String? -> it() } })
    }

    private fun giveUpLeaving(requestId: String) {
        if (leaveAfterSave?.requestId == requestId) leaveAfterSave = null
    }

    /** Exposed to the page as `window.MindShell`. */
    private inner class CoreToShell {
        /** Called by the core on a WebView thread: the message is handled on the main thread. */
        @JavascriptInterface
        fun send(json: String) {
            runOnUiThread { receive(JSONObject(json)) }
        }
    }

    private fun receive(message: JSONObject) {
        when (message.getString("type")) {
            "ready" -> {
                coreReady = true
                render()
                reopen?.let(::open)
            }
            "loaded" -> pendingLoads.remove(message.getString("requestId"))?.let { loaded(it, message) }
            "draftData" -> keepDraft(message)
            "saveData" -> write(message)
            "openLink" -> openLink(message.getString("url"))
            "shortcut" -> runShortcut(message.getString("command"), message.optString("direction"))
            "titleChanged" -> {
                documentTitle = message.getString("title")
                if (!dirty) recentTitleIsSaved()
            }
            "dirtyChanged" -> {
                dirty = message.getBoolean("dirty")
                autoSaveLater(dirty) // a restored draft too, which may come with no draft of its own
                if (!dirty) recentTitleIsSaved()
                render()
            }
            "historyChanged" -> {
                canUndo = message.getBoolean("canUndo")
                canRedo = message.getBoolean("canRedo")
                render()
            }
            "selectionChanged" -> {
                selection = message.optJSONObject("node")
                render()
            }
            "noteChanged" -> {
                val wasEditing = note?.optBoolean("editing") == true
                note = message.optJSONObject("note")
                // The core focuses the note's text, but the WebView shows no keyboard for a focus
                // that no touch in the page started (the pencil is native): it is asked for here.
                if (!wasEditing && note?.optBoolean("editing") == true) {
                    getSystemService(InputMethodManager::class.java).showSoftInput(webView, 0)
                }
                render()
            }
            "error" -> {
                // A refused load leaves the previous map, and so the previous document, open.
                val requestId = message.optString("requestId")
                val load = pendingLoads.remove(requestId)
                if (message.getString("code") == "MAP_MODIFIED" && load?.ifRefused != null) {
                    load.ifRefused.invoke() // nothing replaced: the user chooses
                    return
                }
                saveTargets.remove(requestId)
                giveUpLeaving(requestId)
                if (load != null && load.uri == reopen) stopReopening()
                showError(message.getString("code"))
            }
            else -> Log.d(TAG, "Core: ${message.toString().take(200)}")
        }
    }

    // ---------- helpers ----------

    /**
     * Since Android 15, the app draws under the system bars: the toolbar extends under the
     * status bar, and the rest of the screen stays clear of the other bars, of the camera
     * cutout and of the keyboard. The insets are then consumed: passed on, the keyboard
     * would be subtracted a second time by the WebView, leaving it a visible area of zero
     * height (the map jumped at each key typed).
     */
    private fun keepClearOfSystemBars() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return
        val toolbar = findViewById<View>(R.id.toolbar)
        val navigation = findViewById<View>(R.id.navigation)
        val types = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
        findViewById<View>(R.id.root).setOnApplyWindowInsetsListener { root, insets ->
            val bars = insets.getInsets(types)
            toolbar.setPadding(0, bars.top, 0, 0)
            root.setPadding(bars.left, 0, bars.right, bars.bottom)
            WindowInsets.CONSUMED
        }
        // The ☰ drawer stays between the system bars: the time and the camera remain visible.
        navigation.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(types)
            (view.layoutParams as ViewGroup.MarginLayoutParams).setMargins(0, bars.top, 0, bars.bottom)
            view.requestLayout()
            WindowInsets.CONSUMED
        }
    }

    /** The core's errors are shown from their code, translated; their `message` is only for logs. */
    private fun showError(code: String) = alert(ERROR_TEXTS[code] ?: R.string.error_INTERNAL)

    /** Errors are rare and matter: shown until dismissed on purpose, not by a stray touch. */
    private fun alert(text: Int) {
        if (isFinishing) return
        MaterialAlertDialogBuilder(this).setMessage(text).setPositiveButton(android.R.string.ok, null).create().apply {
            setCanceledOnTouchOutside(false)
            show()
        }
    }

    private fun isDebuggable() = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private companion object {
        const val TAG = "mapling"

        // How long a newer version of a map just read is watched for: 30 s.
        const val NEWER_VERSION_CHECKS = 15
        const val NEWER_VERSION_INTERVAL_MS = 2000L
        const val MENU_SAVE = 2

        // In a recent map's entry of the ☰ drawer, the file's name is smaller than the root's text.
        const val DRAWER_FILE_SCALE = 0.8f

        // Groups of entries in the ☰ drawer.
        const val COMMANDS = 1
        const val ABOUT = 2
        const val MENU_UNDO = 4
        const val MENU_REDO = 5

        val TOOLBAR_ACTIONS = listOf(
            Triple(MENU_UNDO, R.string.undo, R.drawable.ic_undo),
            Triple(MENU_REDO, R.string.redo, R.drawable.ic_redo),
            Triple(MENU_SAVE, R.string.save, R.drawable.ic_save),
        )

        /** The format bar's buttons, by the core's names of the formats (formatNote). */
        val FORMAT_BUTTONS = listOf(
            R.id.format_bold to "bold",
            R.id.format_italic to "italic",
            R.id.format_heading to "heading",
            R.id.format_bullet_list to "bulletList",
            R.id.format_numbered_list to "numberedList",
            R.id.format_task_list to "taskList",
        )

        const val PREFERENCES = PreferencesActivity.STORE

        /** How long after the last change a map is saved, when saving automatically. */
        const val AUTO_SAVE_DELAY_MS = 10_000L
        const val RECENT_MAPS = "recentMaps"
        const val LAST_OPEN = "lastOpen" // the map to reopen at start; removed by Close
        const val NEW_MAP_TEMPLATE = "core/assets/new-map.mm"

        /** The document of a new map not saved yet: no provider's, only a key for its draft. */
        val NEW_MAP: Uri = "mapling:new-map".toUri()

        /**
         * The type of a map created here. Android knows it goes with ".mm" (from Debian's
         * table): a provider making a name unique then numbers it "Map (1).mm", where an
         * unknown type got "Map.mm (1)", a file Freeplane would not recognise.
         */
        const val MAP_TYPE = "application/x-freemind"
        const val SOURCE_URL = "https://github.com/mercibe/mapling"

        /** Shown in About: each license, from the app's assets (see build.gradle.kts). */
        val LICENSES = listOf(
            R.string.license_mapling to listOf("licenses/LICENSE", "licenses/LICENSE-EXCEPTION.md"),
            R.string.license_jsmind to listOf("core/vendor/jsmind-0.9.1/LICENSE"),
            R.string.license_marked to listOf("core/vendor/marked-18.3.0/LICENSE"),
            R.string.license_material_symbols to listOf("licenses/LICENSE-material-symbols.txt"),
        )

        /** Why a map opened read-only: warning codes of `loaded` (docs/BRIDGE.md, section 5). */
        val READ_ONLY_TEXTS = mapOf(
            "FORMAT_TOO_OLD" to R.string.read_only_FORMAT_TOO_OLD,
            "FORMAT_TOO_NEW" to R.string.read_only_FORMAT_TOO_NEW,
            "DUPLICATE_IDS" to R.string.read_only_DUPLICATE_IDS,
        )

        /** Names of the kinds of hidden content, for the notice shown when a map opens. */
        val KIND_NAMES = mapOf(
            "note" to R.string.kind_note,
            "details" to R.string.kind_details,
            "attribute" to R.string.kind_attribute,
            "link" to R.string.kind_link,
            "icon" to R.string.kind_icon,
            "connector" to R.string.kind_connector,
            "image" to R.string.kind_image,
        )

        /** The core's error codes (docs/BRIDGE.md, section 5) and their texts. */
        val ERROR_TEXTS = mapOf(
            "PARSE_ERROR" to R.string.error_PARSE_ERROR,
            "NOT_A_MAP" to R.string.error_NOT_A_MAP,
            "UNSUPPORTED_ENCODING" to R.string.error_UNSUPPORTED_ENCODING,
            "NO_MAP_LOADED" to R.string.error_NO_MAP_LOADED,
            "PROTOCOL_VERSION" to R.string.error_PROTOCOL_VERSION,
            "OUTDATED_COMMAND" to R.string.error_OUTDATED_COMMAND,
            "INTERNAL" to R.string.error_INTERNAL,
        )

        /** Kinds of hidden content, in the order of docs/BRIDGE.md, with their counted text. */
        val HIDDEN_KINDS = listOf(
            "note" to R.plurals.count_note,
            "details" to R.plurals.count_details,
            "attribute" to R.plurals.count_attribute,
            "link" to R.plurals.count_link,
            "icon" to R.plurals.count_icon,
            "connector" to R.plurals.count_connector,
            "image" to R.plurals.count_image,
        )
        const val STATE_DOCUMENT = "document"

        // One of each for the whole process, not per activity: when Android recreates
        // the activity, two writers must never work on the same files.

        /** Writes one save at a time, in request order. */
        val saveWriter = Executors.newSingleThreadExecutor()

        /** Used on the save writer's thread only. */
        val writeCheck = WriteCheck()

        private var drafts: DraftStore? = null

        /**
         * The map the activity showed when it last saved its state, for this process only:
         * a new activity that finds the same map in its saved state was recreated while the
         * app kept running; after the process died, this is null again.
         */
        var shownWhenSaved: String? = null

        @Synchronized
        fun draftStore(context: Context): DraftStore =
            drafts ?: DraftStore(File(context.filesDir, "drafts"), WriterThread()).also { drafts = it }
    }
}
