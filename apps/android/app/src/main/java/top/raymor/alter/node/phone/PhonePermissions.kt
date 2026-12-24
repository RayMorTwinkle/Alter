package top.raymor.alter.node.phone

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Process
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.TimeUnit

internal object PhonePermissions {
    val required = arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.SEND_SMS,
        Manifest.permission.READ_CALL_LOG, Manifest.permission.READ_PHONE_STATE, Manifest.permission.READ_CONTACTS,
        Manifest.permission.ANSWER_PHONE_CALLS, Manifest.permission.CALL_PHONE)
    fun missing(context: Context) = required.filter { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }
    fun has(context: Context, permission: String) = ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    suspend fun grantRoot(context: Context): Boolean = withContext(Dispatchers.IO) {
        // Fixed package/permission arguments only. Never print su output (ROMs can include private data).
        for (permission in missing(context)) {
            runCatching {
                val command = "pm grant --user ${Process.myUserHandle().hashCode()} ${context.packageName} $permission"
                val process = ProcessBuilder("su", "-c", command).redirectErrorStream(true).redirectOutput(java.io.File("/dev/null")).start()
                if (!process.waitFor(8, TimeUnit.SECONDS)) {
                    process.destroyForcibly()
                    return@withContext false
                }
            }
        }
        missing(context).isEmpty()
    }
    fun request(context: Context) {
        context.startActivity(Intent(context, PhonePermissionActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}

/** Launched only by the local NodeSettings action, never by a remote settings mutation. */
class PhonePermissionActivity : androidx.activity.ComponentActivity() {
    private val permissions = registerForActivityResult(androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions()) {
        top.raymor.alter.node.core.Node.permissionsChanged(this)
        finish()
    }
    override fun onCreate(savedInstanceState: android.os.Bundle?) {
        super.onCreate(savedInstanceState)
        val missing = PhonePermissions.missing(this)
        if (missing.isEmpty()) { top.raymor.alter.node.core.Node.permissionsChanged(this); finish() }
        else if (savedInstanceState == null) permissions.launch(missing.toTypedArray())
    }
}
