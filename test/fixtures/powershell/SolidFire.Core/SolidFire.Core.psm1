function Get-SFVolume {
    [CmdletBinding()]
    param(
        [long]$VolumeID,
        [Alias('aid')][long]$AccountID
    )
    throw 'The matcher must not execute the cmdlet.'
}

Export-ModuleMember -Function Get-SFVolume
